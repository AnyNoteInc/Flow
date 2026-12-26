import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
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
