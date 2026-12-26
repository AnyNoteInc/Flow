import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
/** Everything in a folder, by name, size and time: the person's repository must stay as it was. */
async function snapshot(path) {
  const rows = [];
  for (const name of await readdir(path, { recursive: true })) {
    const info = await stat(join(path, name));
    rows.push(`${name} ${info.isFile() ? info.size : 'dir'} ${info.isFile() ? info.mtimeMs : ''}`);
  }
  return rows.sort();
}

// S7-11: Flow's branch of the person's own repository. It lives in Flow's clone: edits, a conflict with a change on disk,
// a commit, a push through «Входящие» and a chat session in the branch leave the person's folder as it was.
test('a branch of the person\'s repository is edited, committed and pushed in Flow\'s own copy', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-branches-'));
  const base = await mkdtemp(join(await realpath(tmpdir()), 'flow-code-'));
  const code = join(base, 'code');
  const pay = join(code, 'pay-api');
  await mkdir(join(pay, 'src'), { recursive: true });
  git(pay, 'init', '-q', '-b', 'main');
  await writeFile(join(pay, 'src', 'Refund.java'), 'class Refund {}\n');
  await writeFile(join(pay, 'src', 'Windows.txt'), '\ufeffодин\r\nдва\r\n');
  git(pay, 'add', '.');
  git(pay, 'commit', '-q', '-m', 'Начало');
  for (const name of Array.from({ length: 30 }, (_, index) => 'feature/task-' + index)) git(pay, 'branch', name);
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', remote);
  git(pay, 'remote', 'add', 'origin', 'file://' + remote);
  git(pay, 'config', 'user.name', 'Виктор');
  git(pay, 'config', 'user.email', 'v@example.invalid');
  const before = await snapshot(pay);
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const violations = [];
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) violations.push(message.text()); });
    await page.locator('h1').waitFor();
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    await page.evaluate(() => document.addEventListener('securitypolicyviolation', event => { window.cspViolations = [...window.cspViolations ?? [], event.violatedDirective]; }));
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, code);
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
    await page.getByRole('button', { name: 'Добавить папку' }).first().click();
    const tree = page.getByRole('tree', { name: 'Репозитории и папки' });
    await tree.getByRole('treeitem', { name: 'pay-api', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Сведения' });

    // A branch from a base found by search in a long list.
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await detail.getByText('Веток «Потока» у этого репозитория пока нет.').waitFor();
    await detail.getByRole('textbox', { name: 'Новая ветка' }).fill('fix/refund');
    await detail.getByRole('combobox', { name: 'Основа' }).click();
    await page.getByRole('combobox', { name: 'Найти ветку' }).fill('task-17');
    assert.deepEqual(await page.getByRole('option').allInnerTexts(), ['feature/task-17']);
    await page.getByRole('combobox', { name: 'Найти ветку' }).fill('main');
    await page.getByRole('option', { name: 'main', exact: true }).click();
    await detail.getByRole('button', { name: 'Создать ветку' }).click();
    await detail.getByText('Ветка создана.', { exact: false }).waitFor();
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const folders = await page.evaluate(generation => window.flow.repos.folders({ generation }), generation);
    const folder = folders.folders[0];
    const node = folder.nodes.find(item => item.name === 'pay-api');
    const ref = { generation, folder: folder.id, node: node.id };
    const branch = (await page.evaluate(ref => window.flow.repos.branches(ref), ref)).branches[0];
    const copy = join(home, 'workspace', 'worktrees', branch.id);

    // The file in the editor; a change on disk meanwhile does not take the person's text away.
    await detail.getByRole('tab', { name: 'Файлы' }).click();
    await detail.getByRole('button', { name: 'src' }).click();
    await detail.getByRole('button', { name: 'Refund.java' }).click();
    const editor = detail.getByRole('textbox', { name: 'Текст файла src/Refund.java' });
    await editor.click();
    await page.keyboard.press('Meta+End');
    await page.keyboard.type('// моя правка\n');
    await writeFile(join(copy, 'src', 'Refund.java'), 'class Refund { long amount; }\n');
    await detail.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await detail.getByRole('alert').filter({ hasText: 'Файл изменился на диске' }).waitFor();
    assert.match(await editor.innerText(), /моя правка/);
    await detail.getByRole('textbox', { name: 'Версия на диске src/Refund.java' }).getByText('long amount').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Refund.java'), 'utf8'), 'class Refund { long amount; }\n');
    await detail.getByRole('button', { name: 'Сохранить мою поверх' }).click();
    await detail.getByText('Сохранено в рабочей копии ветки.').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Refund.java'), 'utf8'), 'class Refund {}\n// моя правка\n');

    // A file of Windows keeps its line ends and byte order mark: only what the person typed changes (S8-12).
    await detail.getByRole('button', { name: 'Windows.txt' }).click();
    await detail.getByRole('textbox', { name: 'Текст файла src/Windows.txt' }).click();
    await page.keyboard.press('Meta+End');
    await page.keyboard.type('три\n');
    await detail.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await detail.getByText('Сохранено в рабочей копии ветки.').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Windows.txt'), 'utf8'), '\ufeffодин\r\nдва\r\nтри\r\n');

    // S8-12: the core's views of the person's folder, and a saved command in a terminal of the branch that no chat owns.
    const log = await page.evaluate(ref => window.flow.repos.log({ ...ref, skip: 0 }), ref);
    assert.equal(log.ok, true);
    assert.deepEqual(log.value.commits.map(commit => commit.subject), ['Начало']);
    const saved = await page.evaluate(ref => window.flow.repos.commands({ ...ref, setup: null, build: 'pwd && echo $((6 * 7))-собрано', test: null }), ref);
    assert.equal(saved.commands.build, 'pwd && echo $((6 * 7))-собрано');
    const shell = await page.evaluate(input => window.flow.repos.openTerminal(input), { ...ref, branch: branch.id, size: { cols: 200, rows: 24 }, run: 'build' });
    assert.equal(shell.ok, true);
    await until(page, async ({ generation, id }) => (await window.flow.repos.terminals({ generation })).some(item => item.id === id && item.ended?.code === 0), { generation, id: shell.terminal.id });
    const printed = await page.evaluate(input => window.flow.repos.attachTerminal(input), { generation, id: shell.terminal.id });
    assert.ok(printed.data.includes(copy) && printed.data.includes('42-собрано'), printed.data);

    // A commit with the author of the repository, then a push that waits in «Входящие».
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await detail.getByRole('button', { name: 'Действия' }).click();
    assert.equal(await detail.getByRole('textbox', { name: 'Автор' }).inputValue(), 'Виктор');
    await detail.getByRole('textbox', { name: 'Сообщение коммита' }).fill('Учесть сумму возврата');
    await detail.getByRole('button', { name: 'Сделать коммит' }).click();
    await detail.getByText('Коммит сделан в ветке fix/refund.').waitFor();
    await detail.getByRole('button', { name: 'Отправить' }).click();
    await detail.getByText('Запрос на отправку ждёт вашего решения во «Входящих».').waitFor();
    assert.throws(() => git(remote, 'rev-parse', '--verify', '-q', 'refs/heads/fix/refund'));
    await page.getByRole('link', { name: /^Входящие/ }).first().click();
    const card = page.getByRole('article', { name: 'Отправка ветки' });
    await card.getByText('Учесть сумму возврата').waitFor();
    await card.getByText('src/Refund.java').waitFor();
    // The server is empty: the card says that the commit of the base goes along.
    await card.getByText('Вместе с ними уйдут коммиты основы, которых нет на сервере: 1.').waitFor();
    await card.getByText('Такой ветки на сервере нет: она появится.', { exact: false }).waitFor();
    await card.getByRole('button', { name: 'Отправить ветку' }).click();
    await page.getByRole('status').filter({ hasText: 'Ветка отправлена.' }).waitFor();
    assert.equal(git(remote, 'log', '-1', '--format=%s %an', 'refs/heads/fix/refund').trim(), 'Учесть сумму возврата Виктор');

    // A chat session in the branch: only once its code may reach Codex; it works in the branch's copy.
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
    await tree.getByRole('treeitem', { name: 'pay-api', exact: true }).click();
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await detail.getByRole('button', { name: 'Действия' }).click();
    assert.equal(await detail.getByRole('button', { name: 'Начать сессию' }).isDisabled(), true);
    await detail.getByRole('tab', { name: 'Параметры' }).click();
    // The box follows the core's answer: it changes once the core has saved the flag.
    await detail.getByRole('checkbox', { name: 'Код не покидает периметр' }).click();
    await detail.getByText('В сессии чата в ветке Codex читает и меняет файлы').waitFor();
    await writeFile(join(copy, 'Заметка.md'), 'Проверить возврат\n');
    // A repository of its own in the copy, as an agent could leave it: shown, never committed.
    await mkdir(join(copy, 'vendor-x'));
    git(join(copy, 'vendor-x'), 'init', '-q');
    git(join(copy, 'vendor-x'), 'commit', '-q', '--allow-empty', '-m', 'x');
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await detail.getByRole('button', { name: 'Действия' }).click();
    await detail.getByRole('button', { name: 'Начать сессию' }).click();
    await until(page, async () => (await window.flow.chat.state('main')).route?.kind === 'branch');
    assert.deepEqual((await page.evaluate(() => window.flow.chat.state('main'))).route,
      { kind: 'branch', branch: branch.id, name: 'fix/refund', repository: 'pay-api' });
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Проверка связи');
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    if (process.platform === 'darwin') {
      await until(page, async () => { const { messages, error } = await window.flow.chat.state('main'); if (error) throw new Error(error); return messages.length === 2; }, null, 30_000);
      assert.equal((await page.evaluate(() => window.flow.chat.state('main'))).messages[1].role, 'assistant');
    } else {
      // Codex can be kept to the branch's files on macOS only: elsewhere the session gives it nothing and says so.
      await until(page, async () => (await window.flow.chat.state('main')).error === 'unauthorized', null, 30_000);
      assert.equal((await page.evaluate(() => window.flow.chat.state('main'))).messages.some(message => message.role === 'assistant' && message.text), false);
    }
    assert.equal((await page.evaluate(() => window.flow.chat.state('main'))).memoryEnabled, false);
    await page.getByRole('button', { name: 'Рабочая панель' }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    await panel.getByRole('region', { name: 'Ветка fix/refund' }).waitFor();
    await panel.getByRole('button', { name: /^Заметка\.md/ }).waitFor();
    await panel.locator('.changes-nested').filter({ hasText: 'vendor-x' }).getByText('вложенный репозиторий · не будет закоммичен').waitFor();
    assert.equal(await panel.getByRole('button', { name: /^vendor-x/ }).count(), 0);

    // The person's folder and its Git are as they were; CodeMirror and the search list kept to the page's policy.
    assert.deepEqual(await snapshot(pay), before);
    assert.deepEqual(await page.evaluate(() => window.cspViolations ?? []), []);
    assert.deepEqual(violations, []);

    // The person's folder is gone while Flow still has a branch of it: it leaves the list only together with the branch.
    await rename(code, code + '-away');
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
    await tree.getByRole('treeitem', { name: 'code', exact: true }).click();
    await detail.getByText('Папка не найдена').waitFor();
    await detail.getByRole('button', { name: 'Убрать из списка' }).click();
    await page.getByRole('status').filter({ hasText: 'В папке есть ветки «Потока». Их неотправленные' }).waitFor();
    assert.ok(await stat(copy));
    await detail.getByRole('button', { name: 'Убрать вместе с ветками' }).click();
    await page.getByText('Добавьте папку, где лежат ваши репозитории').waitFor();
    await assert.rejects(stat(copy), { code: 'ENOENT' });
    assert.ok(await stat(code + '-away'));
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
    await rm(base, { recursive: true, force: true });
  }
});
