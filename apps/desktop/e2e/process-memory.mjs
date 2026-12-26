import assert from 'node:assert/strict';
import { access, appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('memory decisions bind a reviewed version across edits, retries and manual conflicts', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memoryreview-'));
  const file = join(home, 'memory/user.md');
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    const session = await until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const suggest = text => page.evaluate(input => window.flow.memory.suggest(input),
      { ...session, text, origin: { kind: 'manual', scope: { kind: 'user' } } });
    const cards = () => page.evaluate(s => window.flow.inbox.memory(s), session);
    await page.evaluate(() => { location.hash = '#/inbox'; });
    assert.equal(await suggest('Сначала показать сроки.'), 'pending');
    const card = page.getByRole('article', { name: 'Предложение памяти' });
    await card.getByText('Запомнить?').waitFor();
    await assert.rejects(access(file), { code: 'ENOENT' });
    const [{ id, version, digest }] = await cards();
    const old = { ...session, input: { id, version, digest, decision: 'approve' } };
    await card.getByRole('button', { name: 'Исправить' }).click();
    await card.getByLabel('Текст заметки').fill('Сначала показать срок и ответственного.');
    await card.getByRole('button', { name: 'Обновить предложение' }).click();
    await card.getByText('Версия 2').waitFor();
    await assert.rejects(page.evaluate(command => window.flow.inbox.decideMemory(command), old));
    await writeFile(file, '---\nscope: user\n---\n\nРучная запись.\n');
    await card.getByRole('button', { name: 'Принять заметку' }).click();
    await card.getByText('Версия 3').waitFor();
    assert.doesNotMatch(await readFile(file, 'utf8'), /ответственного/);
    const [next] = await cards();
    const reply = await page.evaluate(async command => {
      const pending = await Promise.allSettled([window.flow.inbox.decideMemory(command), window.flow.inbox.decideMemory(command)]);
      return pending.map(value => value.status).sort();
    }, { ...old, input: { ...old.input, version: next.version, digest: next.digest } });
    assert.deepEqual(reply, ['fulfilled', 'rejected']);
    await card.waitFor({ state: 'detached' });
    const text = await readFile(file, 'utf8');
    assert.match(text, /Ручная запись/);
    assert.equal(text.split('Сначала показать срок и ответственного.').length, 2);
    await appendFile(file, '\nВторая ручная запись.\n');
    assert.equal(await suggest('Не сохранять это предложение.'), 'pending');
    await card.getByRole('button', { name: 'Исправить' }).click();
    await card.getByLabel('Текст заметки').fill('Изменённая формулировка.');
    await card.getByRole('button', { name: 'Обновить предложение' }).click();
    await card.getByText('Версия 2').waitFor();
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await card.waitFor({ state: 'detached' });
    assert.equal(await suggest('Не сохранять это предложение.'), 'duplicate');
    assert.equal(await suggest('Изменённая формулировка.'), 'duplicate');
    assert.doesNotMatch(await readFile(file, 'utf8'), /Не сохранять|Изменённая/);
    await page.evaluate(s => window.flow.memory.suggest({
      ...s, origin: { kind: 'manual', scope: { kind: 'team', key: 'billing-api' } }, text: 'Тест команды.',
    }), session);
    await card.getByRole('button', { name: 'Подготовить MR' }).click();
    await card.waitFor({ state: 'detached' });
    await page.getByRole('link', { name: 'Сообщения', exact: true }).click();
    await page.getByText('Черновик MR · billing-api').waitFor();
    await assert.rejects(access(join(home, 'workspace/repos/billing-api/.flow/memory.md')), { code: 'ENOENT' });
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ ...s, owner: 'a'.repeat(64) }), session));
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ generation: s.generation + 1 }), session));
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
});


test('process memory can promote an actual personal fixture, survive its reset and forget across restarts', { timeout: 80_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memorylist-'));
  let app;
  const file = join(home, 'memory/user.md');
  const note = 'Показывай суммы в рублях';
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
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(note);
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByText('Буду показывать суммы в рублях.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Новая сессия', exact: true }).click();
    await page.getByRole('link', { name: 'Память', exact: true }).click();
    await page.locator('.note-personal').getByText(note, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Запомнить', exact: true }).click();
    await page.getByText('Проверьте предложение во «Входящих».').waitFor();
    await assert.rejects(access(file), { code: 'ENOENT' });
    await page.evaluate(() => { location.hash = '#/inbox'; });
    await page.getByRole('button', { name: 'Принять заметку' }).click();
    await page.getByText('Заметка сохранена.').waitFor();
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    await page.evaluate(() => window.flow.memory.codex.reset());
    await page.evaluate(() => { location.hash = '#/memory'; });
    const generation = await until(page, async () => (await window.flow.chat.state('main')).generation);
    assert.deepEqual(await page.evaluate(generation => window.flow.memory.codex.notes({ generation }), generation), []);
    await page.locator('.memory-sections').getByText('Процессы').click();
    const entry = page.locator('.note-entry');
    await entry.getByText(note, { exact: true }).waitFor();
    const stale = await page.evaluate(async generation => {
      const { items: [row] } = await window.flow.memory.list({ generation });
      return { generation, input: { id: row.entry.id, revision: row.revision } };
    }, generation);
    await entry.getByRole('button', { name: 'Закрепить' }).click();
    await entry.getByText('Закреплено').waitFor();
    assert.deepEqual(await page.evaluate(args => window.flow.memory.forget(args), stale), { ok: false, reason: 'changed' });
    await entry.getByRole('button', { name: 'Изменить' }).click();
    await entry.getByLabel('Текст заметки').fill(edited);
    await entry.locator('input[type=date]').fill('2099-12-31');
    await entry.getByRole('button', { name: 'Сохранить' }).click();
    await entry.getByText(edited).waitFor();
    const search = page.getByLabel('Поиск в памяти');
    await search.fill('несуществующая');
    await page.getByText('Запись не найдена').waitFor();
    await search.fill('заказ');
    await entry.getByText(edited).waitFor();
    assert.match(await readFile(file, 'utf8'), /pin:1 until:2099-12-31/);
    for (const [theme, width] of [['dark', 860], ['light', 1440]]) {
      await page.evaluate(theme => window.flow.settings.set('general', { theme }), theme);
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 720), width);
      await until(page, () => document.querySelector('.note-content')?.scrollWidth <= document.querySelector('.note-content')?.clientWidth + 1);
    }
    await app.close();
    page = await ready();
    await page.evaluate(() => { location.hash = '#/memory?tab=processes'; });
    await page.getByText(edited).waitFor();
    await page.getByRole('button', { name: 'Забыть', exact: true }).click();
    await page.getByRole('button', { name: 'Удалить заметку' }).click();
    await page.getByText('Запись удалена из файла и поиска.').waitFor();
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
