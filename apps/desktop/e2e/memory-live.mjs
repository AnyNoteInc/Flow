import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { choose } from './support/select.mjs';
import { until } from './support/workflow.mjs';

// S8-09: the notes as the released application serves them. A signed-in person of any plan owns them, writes and finds
// them, edits the files in any program, reads what Codex keeps for itself and lets the agent of the chat save a summary.
test('outside the training profile the notes open, take a note of the person and follow a file edited by hand', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livememory-'));
  let desktop;
  try {
    // Files made by hand before the first start do not lock the notes away.
    await mkdir(join(home, 'memory/topics'), { recursive: true });
    await writeFile(join(home, 'memory/topics/dacha.md'), '---\nscope: topic\ntopic: dacha\ntitle: Дача\n---\n\n- Забор починить до мая.\n');
    const app = await companyPackage();
    const open = async () => {
      desktop = await launchCompany(home, app);
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(15_000);
      const generation = await until(page, async () => {
        const { generation } = await window.flow.chat.state('main');
        return (await window.flow.memory.areas({ generation })).state === 'ready' && generation;
      });
      const call = (path, input = {}) => page.evaluate(([path, input]) =>
        path.split('.').reduce((target, name) => target[name], window.flow.memory)(input), [path, { generation, ...input }]);
      return { page, call };
    };
    let { page, call } = await open();
    const titles = async () => (await call('areas')).areas.filter(area => area.scope.kind === 'topic').map(({ title, count }) => [title, count]);
    assert.deepEqual(await titles(), [['Дача', 1]]);
    assert.deepEqual((await call('areas')).problems, []);

    const added = await call('add', { target: { kind: 'topic', title: 'Проект Альфа' }, text: 'Договор согласован,\nждём подпись.' });
    assert.equal(added.ok, true);
    assert.deepEqual(await call('add', { target: added.scope, text: 'password: hunter2' }), { ok: false, reason: 'secret' });
    const file = join(home, 'memory/topics', added.scope.key + '.md');
    assert.match(await readFile(file, 'utf8'), /title: Проект Альфа[^]*- Договор согласован, ждём подпись\. <!-- id:m-/);
    const search = async text => (await call('search', { text })).items.map(row => row.entry.text);
    assert.deepEqual(await search('что по проекту Альфе?'), ['Договор согласован, ждём подпись.']);

    // Another program saves the file: the window learns it, and a damaged file is named instead of closing the rest.
    await page.evaluate(() => { window.memoryChanges = 0; window.flow.on('memory.changed', () => { window.memoryChanges++; }); });
    await writeFile(file, await readFile(file, 'utf8') + '- Подписали 3 января.\n');
    await until(page, () => window.memoryChanges > 0);
    assert.deepEqual((await search('подписали')).at(0), 'Подписали 3 января.');
    await writeFile(join(home, 'memory/topics/broken.md'), '---\nscope: topic\ntopic: other\n---\n- Чужая.\n');
    const page1 = await call('list', { kind: 'topic' });
    assert.equal(page1.total, 3);
    assert.deepEqual(page1.problems, [{ file: 'memory/topics/broken.md', reason: 'area' }]);

    // What Codex wrote for itself is shown as it is, and only from its own folder.
    await mkdir(join(home, 'state/codex/memories_v2'), { recursive: true });
    await writeFile(join(home, 'state/codex/memories_v2/MEMORY.md'), '# Memory\n\nЧеловек считает суммы в рублях.\n');
    const { stores } = await call('codex.files');
    assert.deepEqual(stores.map(({ store, state, files }) => [store, state, files.map(item => item.path)]), [['chat', 'ready', ['memories_v2/MEMORY.md']], ['processes', 'ready', []]]);
    assert.match((await call('codex.read', { store: 'chat', path: 'memories_v2/MEMORY.md' })).text, /в рублях/);
    assert.deepEqual(await call('codex.read', { store: 'chat', path: '../../memory/topics/dacha.md' }), { ok: false, reason: 'gone' });
    assert.deepEqual((await call('codex.search', { text: 'сумма в рублях' })).map(hit => [hit.path, hit.line]), [['memories_v2/MEMORY.md', 3]]);
    await desktop.evaluate(({ shell }) => { shell.openPath = async path => { globalThis.opened = path; return ''; }; });
    await call('openFolder', { place: 'flow' });
    assert.equal(await desktop.evaluate(() => globalThis.opened), join(home, 'memory'));

    // The agent of the chat saves a summary: one card, nothing in the file before the decision, and the agent hears of it.
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    const log = page.getByRole('log', { name: 'Сообщения чата' });
    const say = async (text, answer) => {
      await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
      await page.getByRole('button', { name: 'Отправить сообщение' }).click();
      await log.getByText(answer).waitFor();
    };
    await say('Запомни сводку почты', 'Записи ждут вашего решения: 20.');
    const batches = () => page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.inbox.memoryBatches({ generation });
    });
    const [card, ...more] = await batches();
    assert.deepEqual([more.length, card.title, card.items.length, card.source.external], [0, 'Почта', 20, 'yes']);
    assert.deepEqual((await titles()).filter(([title]) => title === 'Почта'), []);
    const decided = await page.evaluate(async ({ id, version, digest }) => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.inbox.decideMemoryBatch({ generation, input: { id, version, digest, decision: 'approve' } });
    }, card);
    assert.deepEqual(decided, { ok: true, outcome: 'saved' });
    await log.getByText('Сводка сохранена.').waitFor();
    assert.deepEqual(await batches(), []);

    // A new session after a restart finds the letter by another form of its words.
    await desktop.close();
    ({ page, call } = await open());
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение' }).fill('Какой прогресс по проекту Альфа?');
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByRole('log', { name: 'Сообщения чата' }).getByText('Письмо 7: проект Альфа, этап 7 согласован.').waitFor();
    const { items: [row] } = await call('search', { text: 'договор' });
    assert.equal((await call('forget', { input: { id: row.entry.id, revision: row.revision } })).ok, true);
    assert.doesNotMatch(await readFile(file, 'utf8'), /Договор/);
    assert.deepEqual((await titles()).sort(), [['Дача', 1], ['Почта', 20], ['Проект Альфа', 1]]);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('a person decides on a summary where it waits, finds it again and goes back to its chat, and reads what Codex keeps', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livenotes-'));
  let desktop;
  try {
    await mkdir(join(home, 'state/codex/memories_v2'), { recursive: true });
    await writeFile(join(home, 'state/codex/memories_v2/MEMORY.md'), '# Memory\n\n## Предпочтения\n\n- Человек считает суммы в рублях.\n- Любит короткие ответы.\n');
    desktop = await launchCompany(home, await companyPackage());
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const link = name => page.getByRole('link', { name, exact: true });
    const button = (name, root = page) => root.getByRole('button', { name, exact: true });
    const tab = name => page.getByRole('tab', { name, exact: true });
    const search = page.getByRole('searchbox', { name: 'Поиск в памяти' });
    const file = join(home, 'memory/topics/pochta.md');

    await link('Память').click();
    await page.getByText(/Память пока пуста/).waitFor();
    await link('Чат').click();
    const log = page.getByRole('log', { name: 'Сообщения чата' });
    await page.getByRole('textbox', { name: 'Сообщение' }).fill('Запомни сводку почты');
    await button('Отправить сообщение').click();
    // The card stands under the answer, so nothing sends the person to the Inbox for it.
    const card = page.getByRole('article', { name: 'Заметки из чата' });
    await log.getByRole('article', { name: 'Заметки из чата' }).getByText('Сохранить в дело «Почта»?').waitFor();
    assert.equal(await log.getByRole('link', { name: 'Решение во «Входящих»' }).count(), 0);

    // The same card on the screen of the notes: one is dropped, one is corrected, the rest is saved with one press.
    await link('Память').click();
    await page.getByText('Ждут решения · 1').waitFor();
    await button('Показать').click();
    await button('Исправить', card).click();
    await button('Убрать заметку 20', card).click();
    const first = card.getByRole('textbox', { name: 'Заметка 1', exact: true });
    await first.fill('password: hunter2');
    await button('Сохранить', card).click();
    await card.getByRole('alert').getByText(/пароль или ключ/).waitFor();
    await first.fill('Счёт оплатить до пятницы.');
    await button('Сохранить', card).click();
    await page.getByText('Сохранено в дело «Почта», заметок: 19.').waitFor();
    await page.getByText(/Ждут решения/).waitFor({ state: 'detached' });
    const text = await readFile(file, 'utf8');
    assert.equal(text.match(/^- /gm).length, 19);
    assert.match(text, /Счёт оплатить до пятницы\./);
    assert.doesNotMatch(text, /Письмо 20|hunter2/);

    // The matter opens beside the list of matters, and a new note goes there without a choice.
    await tab('Дела').click();
    await page.getByRole('option', { name: /^Почта/, selected: true }).waitFor();
    await button('Добавить заметку').click();
    const dialog = page.getByRole('dialog', { name: 'Новая заметка' });
    await dialog.getByRole('textbox', { name: 'Заметка', exact: true }).fill('Ответить **Вере** до обеда.');
    await button('Сохранить', dialog).click();
    await page.getByText('Сохранено: Дело «Почта»').waitFor();
    await page.locator('.note strong').getByText('Вере', { exact: true }).waitFor();
    await tab('Люди').click();
    await page.getByText(/кто за что отвечает/).waitFor();
    await tab('Все').click();
    await search.fill('что со счетами?');
    const found = page.getByRole('article', { name: 'Дело «Почта»' });
    await found.first().getByText('Счёт оплатить до пятницы.').waitFor();

    // Its source is the session it was saved from, also when another one is open.
    await link('Чат').click();
    await log.getByText('Сводка сохранена.').waitFor();
    await button('Новая сессия').first().click();
    await log.getByText('Сводка сохранена.').waitFor({ state: 'detached' });
    const openSource = async () => {
      await link('Память').click();
      await search.fill('что со счетами?');
      await found.first().getByRole('link', { name: 'из чата' }).click();
    };
    await openSource();
    await log.getByText('Сводка сохранена.').waitFor();
    await page.evaluate(async () => {
      const { threadId, generation, session } = await window.flow.chat.state('main');
      await window.flow.chat.new();
      const next = await window.flow.chat.state('main');
      await window.flow.chat.remove({ threadId, generation: next.generation ?? generation, id: session });
    });
    await openSource();
    await log.getByText('Эта сессия удалена. Заметки из неё остались в памяти.').waitFor();

    // What Codex remembered is found by the same field, is only read, and a chosen piece of it becomes a note.
    await link('Память').click();
    await search.fill('суммы в рублях');
    await page.getByRole('region', { name: 'Нашлось в памяти Codex' }).getByRole('link', { name: /Человек считает суммы в рублях/ }).click();
    await page.getByRole('tab', { name: 'Память Codex', selected: true }).waitFor();
    assert.equal(await search.inputValue(), '');
    const line = page.locator('.flow-detail li').getByText('Человек считает суммы в рублях.');
    await line.waitFor();
    await line.evaluate(element => getSelection().selectAllChildren(element));
    await button('Взять в заметки').click();
    assert.equal(await dialog.getByRole('textbox', { name: 'Заметка', exact: true }).inputValue(), 'Человек считает суммы в рублях.');
    await choose(dialog.getByLabel('Куда сохранить'), { label: 'Предпочтения' });
    await button('Сохранить', dialog).click();
    await page.getByText('Сохранено: Предпочтения').waitFor();
    await tab('Предпочтения').click();
    await page.getByRole('article', { name: 'Предпочтения' }).getByText('Человек считает суммы в рублях.').waitFor();

    // A damaged file is named on the screen and does not close the rest.
    await writeFile(join(home, 'memory/topics/broken.md'), '---\nscope: topic\ntopic: other\n---\n- Чужая.\n');
    await page.getByText('Прочитано не всё: проверьте файлы памяти').click();
    await page.getByText('memory/topics/broken.md: в заголовке указан другой раздел').waitFor();
    for (const width of [860, 1280]) {
      await page.setViewportSize({ width, height: 640 });
      for (const kind of ['', '?kind=topic', '?kind=codex']) {
        await page.evaluate(kind => { location.hash = '#/memory' + kind; }, kind);
        await page.locator('.note, .codex-file').first().waitFor();
        assert.deepEqual(await page.evaluate(() => [document.querySelector('main'), ...document.querySelectorAll('.memory, .memory *')]
          .filter(item => item.clientWidth && item.scrollWidth > item.clientWidth + 1 && getComputedStyle(item).overflowX === 'visible').map(item => item.className)), [], kind + ' at ' + width);
      }
    }
    await page.evaluate(() => window.flow.auth.signOut({ pendingOnly: false }));
    await page.evaluate(() => { location.hash = '#/memory'; });
    await page.getByText('Память откроется после входа через ChatGPT.').waitFor();
    await link('Перейти ко входу').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
