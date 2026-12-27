import assert from 'node:assert/strict';
import { access, appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { proposeNote } from './support/memory.mjs';
import { choose } from './support/select.mjs';
import { until } from './support/workflow.mjs';

test('memory decisions bind a reviewed version across edits, retries and manual conflicts', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memoryreview-'));
  const file = join(home, 'memory/user.md');
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    const ready = () => until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const session = await ready();
    const card = page.getByRole('article', { name: 'Предложение памяти' });
    const button = name => card.getByRole('button', { name, exact: true });
    const cards = () => page.evaluate(s => window.flow.inbox.memory(s), session);
    const suggest = async text => {
      const outcome = await proposeNote(page, home, text);
      await page.reload();
      await ready();
      return outcome;
    };
    await page.evaluate(() => { location.hash = '#/inbox'; });
    assert.equal(await suggest('Сначала показать сроки.'), 'pending');
    await card.getByText('Запомнить?').waitFor();
    await assert.rejects(access(file), { code: 'ENOENT' });
    const [{ id, version, digest }] = await cards();
    const old = { ...session, input: { id, version, digest, decision: 'approve' } };
    await button('Исправить').click();
    const field = card.getByLabel('Текст заметки');
    // A text the notes do not take stays on the card with its reason.
    await field.fill('password: hunter2');
    await button('Сохранить').click();
    await card.getByRole('alert').getByText(/пароль или ключ/).waitFor();
    // The card was read before the file changed in another program: nothing is saved over it.
    await writeFile(file, '---\nscope: user\n---\n\nРучная запись.\n');
    await field.fill('Сначала показать срок и ответственного.');
    await button('Сохранить').click();
    await page.getByText('Файл изменился. Сверьте заметку ещё раз.').waitFor();
    await assert.rejects(page.evaluate(command => window.flow.inbox.decideMemory(command), old));
    assert.doesNotMatch(await readFile(file, 'utf8'), /ответственного/);
    // Edited and saved with one press.
    await button('Исправить').click();
    await field.fill('Сначала показать срок и ответственного.');
    await button('Сохранить').click();
    await card.waitFor({ state: 'detached' });
    await page.getByText('Заметка сохранена.').waitFor();
    const text = await readFile(file, 'utf8');
    assert.match(text, /Ручная запись/);
    assert.equal(text.split('Сначала показать срок и ответственного.').length, 2);

    await appendFile(file, '\nВторая ручная запись.\n');
    assert.equal(await suggest('Не сохранять это предложение.'), 'pending');
    const [next] = await cards();
    const command = { ...session, input: { id: next.id, version: next.version, digest: next.digest, decision: 'reject' } };
    assert.equal(await page.evaluate(async input => {
      const edit = { ...input, input: { ...input.input, decision: 'edit', text: 'Изменённая формулировка.' } };
      return window.flow.inbox.decideMemory(edit);
    }, command), 'pending');
    const [edited] = await cards();
    assert.equal(edited.version, next.version + 1);
    // Two windows, one decision.
    const reply = await page.evaluate(async command => (await Promise.allSettled([1, 2].map(() => window.flow.inbox.decideMemory(command))))
      .map(value => value.status).sort(), { ...command, input: { ...command.input, version: edited.version, digest: edited.digest } });
    assert.deepEqual(reply, ['fulfilled', 'rejected']);
    await card.waitFor({ state: 'detached' });
    assert.equal(await suggest('Не сохранять это предложение.'), 'duplicate');
    assert.equal(await suggest('Изменённая формулировка.'), 'duplicate');
    assert.doesNotMatch(await readFile(file, 'utf8'), /Не сохранять|Изменённая/);
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ ...s, owner: 'a'.repeat(64) }), session));
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ generation: s.generation + 1 }), session));
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
});

test('an answer kept from the chat leads back to its session, survives a reset of Codex memory and is forgotten across restarts', { timeout: 90_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memorylist-'));
  let app;
  const file = join(home, 'memory/user.md');
  const answer = 'Буду показывать суммы в рублях.';
  const edited = 'Суммы по заказам показывай в рублях.';
  async function ready() {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(9_000);
    await until(page, async () => (await window.flow.chat.state('main')).route);
    return page;
  }
  try {
    let page = await ready();
    const log = page.getByRole('log', { name: 'Сообщения чата' });
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Показывай суммы в рублях');
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await log.getByText(answer, { exact: true }).waitFor();
    // The person picked the text: it is saved at once, without a card.
    await log.getByRole('button', { name: 'Запомнить', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Новая заметка' });
    assert.equal(await dialog.getByRole('textbox', { name: 'Заметка', exact: true }).inputValue(), answer);
    await choose(dialog.getByLabel('Куда сохранить'), { label: 'Предпочтения' });
    await dialog.getByRole('button', { name: 'Сохранить' }).click();
    await log.getByText('Сохранено: Предпочтения').waitFor();
    assert.match(await readFile(file, 'utf8'), /Буду показывать суммы в рублях\..*session:/);
    const generation = await until(page, async () => (await window.flow.chat.state('main')).generation);
    assert.deepEqual(await page.evaluate(generation => window.flow.inbox.memory({ generation }), generation), []);

    await page.getByRole('button', { name: 'Новая сессия', exact: true }).click();
    await page.getByRole('link', { name: 'Память', exact: true }).click();
    const entry = page.getByRole('article', { name: 'Предпочтения' });
    await entry.getByRole('link', { name: 'из чата' }).click();
    await log.getByText(answer, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#/overview');

    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    await page.evaluate(() => window.flow.memory.codex.reset());
    await page.evaluate(() => { location.hash = '#/memory?kind=user'; });
    await entry.getByText(answer, { exact: true }).waitFor();
    const act = async name => {
      await entry.getByRole('button', { name: 'Действия с заметкой' }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    const stale = await until(page, async () => {
      const { generation } = await window.flow.chat.state('main');
      const { items: [row] } = await window.flow.memory.list({ generation });
      return row && { generation, input: { id: row.entry.id, revision: row.revision } };
    });
    await act('Закрепить');
    await entry.getByText('Закреплена', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(args => window.flow.memory.forget(args), stale), { ok: false, reason: 'changed' });
    await act('Изменить');
    const change = page.getByRole('dialog', { name: 'Изменить заметку' });
    await change.getByRole('textbox', { name: 'Заметка', exact: true }).fill('password=unsafe');
    await change.getByRole('button', { name: 'Сохранить' }).click();
    await change.getByRole('alert').getByText(/пароль или ключ/).waitFor();
    await change.getByRole('textbox', { name: 'Заметка', exact: true }).fill(edited);
    await change.getByLabel('Помнить до (необязательно)').fill('2099-12-31');
    await change.getByRole('button', { name: 'Сохранить' }).click();
    await entry.getByText(edited).waitFor();
    await entry.getByText('До 31 дек. 2099', { exact: false }).waitFor();
    const search = page.getByRole('searchbox', { name: 'Поиск в памяти' });
    await search.fill('несуществующая');
    await page.getByText('В этом разделе ничего не нашлось.').waitFor();
    await search.fill('заказы');
    await entry.getByText(edited).waitFor();
    assert.match(await readFile(file, 'utf8'), /pin:1 until:2099-12-31/);
    for (const [theme, width] of [['dark', 860], ['light', 1440]]) {
      await page.evaluate(theme => window.flow.settings.set('general', { theme }), theme);
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 720), width);
      await until(page, () => ['main', '.memory', '.note'].every(name => { const box = document.querySelector(name); return box && box.scrollWidth <= box.clientWidth + 1; }));
    }
    await app.close();
    page = await ready();
    // The address of earlier versions still opens the notes.
    await page.evaluate(() => { location.hash = '#/memory?tab=processes'; });
    await page.getByRole('tab', { name: 'Процессы', selected: true }).waitFor();
    await page.getByRole('tab', { name: 'Все', exact: true }).click();
    await page.getByRole('article', { name: 'Предпочтения' }).getByRole('button', { name: 'Действия с заметкой' }).click();
    await page.getByRole('menuitem', { name: 'Забыть' }).click();
    await page.getByRole('dialog', { name: 'Забыть заметку?' }).getByRole('button', { name: 'Забыть' }).click();
    await page.getByText('Заметка забыта.').waitFor();
    assert.ok(!(await readFile(file, 'utf8')).includes(edited));
    await app.close();
    page = await ready();
    const result = await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.memory.search({ generation, text: 'рубл' });
    });
    assert.equal(result.total, 0);
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
});
