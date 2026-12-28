import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { git, snapshot } from './support/person-repository.mjs';
import { until } from './support/workflow.mjs';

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
  let before = await snapshot(pay);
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

    // A branch from a base found by search in a long list. A name Git refuses gets the reason, and the window stays.
    await detail.getByRole('button', { name: 'Работать в ветке', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Работать в ветке' });
    await dialog.getByRole('combobox', { name: 'От какой ветки' }).click();
    await page.getByRole('combobox', { name: 'Найти ветку' }).fill('task-17');
    assert.deepEqual(await page.getByRole('option').allInnerTexts(), ['feature/task-17']);
    await page.getByRole('combobox', { name: 'Найти ветку' }).fill('main');
    await page.getByRole('option', { name: 'main', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Имя новой ветки' }).fill('fix..refund');
    await dialog.getByRole('button', { name: 'Начать' }).click();
    await dialog.getByRole('alert').filter({ hasText: 'Git не примет такое имя' }).waitFor();
    await dialog.getByRole('textbox', { name: 'Имя новой ветки' }).fill('fix/refund');
    await dialog.getByRole('button', { name: 'Начать' }).click();
    // The copy opens on the branch it came from.
    const row = detail.getByRole('region', { name: 'Копия fix/refund' });
    await row.getByRole('button', { name: 'Терминал' }).waitFor();
    assert.equal(await detail.locator('.branch-list > li', { has: page.getByRole('region', { name: 'Копия fix/refund' }) }).locator('.branch-row code').textContent(), 'main');
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const folders = await page.evaluate(generation => window.flow.repos.folders({ generation }), generation);
    const folder = folders.folders[0];
    const node = folder.nodes.find(item => item.name === 'pay-api');
    const ref = { generation, folder: folder.id, node: node.id };
    const branch = (await page.evaluate(ref => window.flow.repos.branches(ref), ref)).branches[0];
    const copy = join(home, 'workspace', 'worktrees', branch.id);

    // The file in the editor; a change on disk meanwhile does not take the person's text away.
    await row.getByRole('button', { name: 'Код', exact: true }).click();
    const files = detail.getByRole('tree', { name: 'Файлы ветки' });
    await files.getByRole('treeitem', { name: 'src', exact: true }).click();
    await files.getByRole('treeitem', { name: 'Refund.java', exact: true }).click();
    const editor = detail.getByRole('textbox', { name: 'Текст файла src/Refund.java' });
    await editor.click();
    await page.keyboard.press('Meta+End');
    await page.keyboard.type('// моя правка\n');
    await writeFile(join(copy, 'src', 'Refund.java'), 'class Refund { long amount; }\n');
    await detail.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await detail.getByRole('status').filter({ hasText: 'Файл изменился на диске' }).waitFor();
    assert.match(await editor.innerText(), /моя правка/);
    await detail.getByRole('textbox', { name: 'Версия на диске src/Refund.java' }).getByText('long amount').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Refund.java'), 'utf8'), 'class Refund { long amount; }\n');
    await detail.getByRole('button', { name: 'Сохранить мою поверх' }).click();
    await detail.getByText('Сохранено в копии ветки.').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Refund.java'), 'utf8'), 'class Refund {}\n// моя правка\n');

    // A file of Windows keeps its line ends and byte order mark: only what the person typed changes (S8-12).
    await detail.getByRole('treeitem', { name: 'Windows.txt', exact: true }).click();
    await detail.getByRole('textbox', { name: 'Текст файла src/Windows.txt' }).click();
    await page.keyboard.press('Meta+End');
    await page.keyboard.type('три\n');
    await detail.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await detail.getByText('Сохранено в копии ветки.').waitFor();
    assert.equal(await readFile(join(copy, 'src', 'Windows.txt'), 'utf8'), '\ufeffодин\r\nдва\r\nтри\r\n');

    // A commit with the author of the repository, then a push that waits in «Входящие».
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await row.getByRole('button', { name: /^src\/Refund\.java · Изменён/ }).click();
    await row.locator('[data-kind=added]', { hasText: 'моя правка' }).waitFor();
    await row.getByText('Автор: Виктор').waitFor();
    await row.getByRole('textbox', { name: 'Сообщение коммита' }).fill('Учесть сумму возврата');
    await row.getByRole('button', { name: 'Сделать коммит' }).click();
    await row.getByText('Коммит сделан в копии ветки fix/refund.').waitFor();
    const fetching = await row.locator('.copy-command').textContent();
    await row.getByRole('button', { name: 'Отправить' }).click();
    await row.getByRole('status').filter({ hasText: 'Запрос на отправку ждёт вашего решения во «Входящих».' }).waitFor();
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

    // The base went on in the person's folder: the copy takes the new commit, under the name the person signs with.
    git(pay, 'commit', '-q', '--allow-empty', '-m', 'Дальше в main');
    before = await snapshot(pay);
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
    await detail.getByRole('button', { name: 'Обновить сведения' }).click();
    await row.getByRole('button', { name: 'Забрать' }).click();
    await row.getByText('Новые коммиты ветки main теперь в копии.').waitFor();
    assert.deepEqual(git(copy, 'log', '--format=%s', '--no-merges').trim().split('\n').sort(), ['Дальше в main', 'Начало', 'Учесть сумму возврата'].sort());

    // A chat session in the branch: only once its code may reach Codex; it works in the branch's copy.
    // The repository, its tab and the open copy are where the person left them. Next to the actions it says why there is no session.
    await row.getByText('Codex не видит код этого репозитория').waitFor();
    assert.equal(await row.getByRole('button', { name: 'Сессия с Codex' }).count(), 0);
    await row.getByRole('button', { name: 'Изменить в «Параметрах»' }).click();
    // The box follows the core's answer: it changes once the core has saved the flag.
    await detail.getByRole('switch', { name: 'Код не покидает периметр' }).click();
    await detail.getByText('В сессии чата в ветке Codex читает и меняет файлы').waitFor();
    await writeFile(join(copy, 'Заметка.md'), 'Проверить возврат\n');
    // A repository of its own in the copy, as an agent could leave it: shown, never committed.
    await mkdir(join(copy, 'vendor-x'));
    git(join(copy, 'vendor-x'), 'init', '-q');
    git(join(copy, 'vendor-x'), 'commit', '-q', '--allow-empty', '-m', 'x');
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await row.getByRole('button', { name: 'Сессия с Codex' }).click();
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

    // The command the screen offers brings the branch into the person's folder without a server; they run it themselves.
    execSync(fetching, { cwd: pay, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'pipe' });
    assert.equal(git(pay, 'rev-parse', 'fix/refund'), git(copy, 'rev-parse', 'HEAD'));


    // The folder is restored from a copy, and Flow no longer knows it. Pointed at again, it keeps the branch with a commit
    // that was never sent; its code goes to Codex only after a new consent.
    git(copy, '-c', 'user.name=Тест', '-c', 'user.email=t@t.invalid', 'commit', '-q', '--allow-empty', '-m', 'Не отправлен');
    const unsent = git(copy, 'rev-parse', 'HEAD').trim();
    await cp(code, code + '-new', { recursive: true, preserveTimestamps: true });
    await rm(code, { recursive: true });
    await rename(code + '-new', code);
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
    await tree.getByRole('treeitem', { name: 'code', exact: true }).click();
    await detail.getByText('Папка не найдена', { exact: false }).waitFor();
    await detail.getByRole('button', { name: 'Указать папку заново' }).click();
    await page.getByRole('status').filter({ hasText: 'Папка снова узнана, ветки «Потока» на месте.' }).waitFor();
    await tree.getByRole('treeitem', { name: 'pay-api', exact: true }).click();
    await detail.getByRole('tab', { name: 'Параметры' }).click();
    await detail.getByText('Codex не видит код этого репозитория.').waitFor();
    assert.equal(await detail.getByRole('switch', { name: 'Код не покидает периметр' }).isChecked(), true);
    await detail.getByRole('tab', { name: 'Ветки' }).click();
    await detail.getByText('fix/refund', { exact: true }).first().waitFor();
    // The session in the branch renewed the generation.
    const kept = await page.evaluate(async ref => window.flow.repos.branches({ ...ref, generation: (await window.flow.chat.state('main')).generation }), ref);
    assert.deepEqual([kept.perimeter, kept.branches.map(item => [item.id, item.head, item.state])], [true, [[branch.id, unsent, 'ready']]]);

    // The person's folder is gone while Flow still has a branch of it: it leaves the list only together with the branch.
    await rename(code, code + '-away');
    await tree.getByRole('treeitem', { name: 'code', exact: true }).click();
    await detail.getByRole('button', { name: 'Обновить' }).click();
    await detail.getByText('Папка не найдена', { exact: false }).waitFor();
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
