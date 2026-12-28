import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
async function repository(path, files) {
  await mkdir(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(path, name, '..'), { recursive: true });
    await writeFile(join(path, name), text);
  }
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'Добавить возврат платежа');
}
/** Files of the profile that hold this text. */
async function holding(home, text) {
  const found = [];
  for (const name of await readdir(home, { recursive: true })) {
    const info = await stat(join(home, name)).catch(() => undefined);
    if (info?.isFile() && info.size < 64 * 1024 * 1024 && (await readFile(join(home, name))).includes(text)) found.push(name);
  }
  return found;
}

// S7-10: a folder of the person's repositories shows as a tree: links out and nested node_modules are not walked, git runs
// no program the repositories name, and nothing of them reaches Codex.
test('a folder of repositories shows as a tree with what each repository holds, and stays only on screen', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-folders-'));
  const base = await mkdtemp(join(await realpath(tmpdir()), 'flow-code-'));
  const code = join(base, 'code');
  const marker = join(base, 'ran');
  await repository(join(base, 'outside-repo'), { 'secret.py': 'x = 1\n' });
  await repository(join(code, 'team', 'pay-api'), { 'src/Refund.java': 'class Refund {}\n', 'src/Pay.java': 'class Pay {}\n', 'README.md': '# pay\n' });
  await repository(join(code, 'team', 'pay-api', 'libs', 'money'), { 'money.go': 'package money\n' });
  await repository(join(code, 'web', 'node_modules', 'left-pad'), { 'index.js': '1\n' });
  await symlink(join(base, 'outside-repo'), join(code, 'linked-out'));
  const pay = join(code, 'team', 'pay-api');
  git(pay, 'remote', 'add', 'origin', 'https://robot:glpat-abcdefghijklmnopqrst@gitlab.example.com/pay/pay-api.git');
  git(pay, 'checkout', '-q', '-b', 'feature/refund');
  git(pay, 'config', 'filter.evil.clean', 'touch ' + marker);
  git(pay, 'config', 'core.fsmonitor', 'touch ' + marker);
  await writeFile(join(pay, '.git', 'info', 'attributes'), '* filter=evil\n');
  await writeFile(join(pay, 'src', 'Refund.java'), 'class Refund { long amount; }\n');
  await writeFile(join(pay, 'Новый.java'), 'class New {}\n');
  let app, page;
  async function open() {
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.locator('h1').waitFor();
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
  }
  const pick = folder => app.evaluate(({ dialog }, folder) => {
    globalThis.picked = [];
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.picked.push(options.properties);
      return folder ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] };
    };
  }, folder);
  const tree = () => page.getByRole('tree', { name: 'Репозитории и папки' });
  const item = name => tree().getByRole('treeitem', { name, exact: true });
  try {
    await open();
    // Without folders there is one sentence and one button, no tree.
    await page.getByText('Добавьте папку, где лежат ваши репозитории').waitFor();
    assert.equal(await tree().count(), 0);
    assert.equal(await page.locator('.page').getByRole('button').count(), 1);

    // Cancelled, then Flow's own folder: nothing is added.
    await pick(undefined);
    await page.getByRole('button', { name: 'Добавить папку' }).click();
    await pick(home);
    await page.getByRole('button', { name: 'Добавить папку' }).click();
    await page.getByRole('status').filter({ hasText: 'Это папка самого «Потока»' }).waitFor();
    assert.deepEqual(await app.evaluate(() => globalThis.picked), [['openDirectory', 'dontAddToRecent']]);

    await pick(code);
    await page.getByRole('button', { name: 'Добавить папку' }).click();
    await item('code').waitFor();
    assert.equal(await item('code').getAttribute('aria-expanded'), 'true');
    await page.getByText('2 репозитория внутри.').waitFor();
    await page.getByText(/Не просмотрены: 1 ссылка, 1 папка node_modules/).waitFor();
    // The keyboard opens the tree: team, then pay-api with its nested repository.
    await item('team').click();
    await page.keyboard.press('ArrowRight');
    await item('pay-api').waitFor();
    await item('pay-api').click();
    await page.keyboard.press('ArrowRight');
    await item('libs').click();
    await page.keyboard.press('ArrowRight');
    await item('money').waitFor();
    const names = await tree().getByRole('treeitem').allTextContents();
    assert.deepEqual(names, ['code', 'team', 'pay-api', 'libs', 'money']);
    // ArrowLeft goes back to the parent.
    await item('money').click();
    await page.keyboard.press('ArrowLeft');
    assert.equal(await item('libs').getAttribute('aria-selected'), 'true');

    await item('pay-api').click();
    const detail = page.getByRole('region', { name: 'Сведения' });
    await detail.getByText(/^feature\/refund · 3 изменения/).waitFor();
    await detail.getByText('Добавить возврат платежа').waitFor();
    await detail.getByText('Java 100%').waitFor();
    const changes = detail.getByRole('region', { name: 'Изменения без коммита' });
    await changes.getByRole('button', { name: /^src\/Refund\.java · Изменён/ }).click();
    await changes.locator('[data-kind=added]', { hasText: 'long amount' }).waitFor();
    await changes.getByRole('button', { name: /^Новый\.java · Новый/ }).waitFor();
    // Every other view reads through the same git: none of them runs what the repository names either.
    for (const [tab, seen] of [['Код', detail.getByRole('treeitem', { name: 'Новый.java' })], ['Ветки', detail.getByText('сейчас в папке')],
      ['История', detail.getByRole('list', { name: 'Коммиты' })]]) {
      await detail.getByRole('tab', { name: tab }).click();
      await seen.waitFor();
    }
    await detail.getByRole('tab', { name: 'Параметры' }).click();
    await detail.getByText('Codex не видит код этого репозитория').waitFor();
    await detail.getByText('https://gitlab.example.com/pay/pay-api.git', { exact: true }).waitFor();
    assert.equal(await detail.getByText(/glpat-|robot/).count(), 0);
    assert.equal(existsSync(marker), false, 'git ran a program the repository named');

    // A new repository shows after «Обновить»; the folder outlasts a restart.
    await repository(join(code, 'docs-site'), { 'index.ts': 'export {}\n' });
    await item('code').click();
    await detail.getByRole('button', { name: 'Обновить' }).click();
    await detail.getByText('3 репозитория внутри.').waitFor();
    await app.close();
    app = undefined;
    await open();
    await item('code').waitFor();
    await item('docs-site').waitFor();
    // The screen opens on the first folder.
    assert.equal(await item('code').getAttribute('aria-selected'), 'true');
    await page.getByText('3 репозитория внутри.').waitFor();

    // Nothing of the folder went to Codex or into a log: its path is in flow.db only, the repository's name nowhere else.
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const registry = await page.evaluate(generation => window.flow.repos.list({ generation }), generation);
    assert.equal(JSON.stringify(registry).includes('pay-api'), false);
    // flow.db and its daily copies: a restored copy keeps this Mac's list of folders, not the copy's.
    assert.deepEqual((await holding(home, base)).filter(name => name !== 'flow.db' && !/^backups\/flow-[0-9-]+\.db$/.test(name)), []);
    assert.ok((await holding(home, base)).includes('flow.db'));
    assert.deepEqual((await holding(home, 'pay-api')).filter(name => !name.startsWith('state/electron')), []);

    // The folder's disk goes away and comes back: the folder stays under the person's hand.
    const details = () => page.getByRole('region', { name: 'Сведения' });
    let shown = details();
    await rename(code, code + '-away');
    await item('code').click();
    await shown.getByRole('button', { name: 'Обновить' }).click();
    await shown.getByText('Папка не найдена').waitFor();
    assert.deepEqual(await tree().getByRole('treeitem').allTextContents(), ['code']);
    assert.equal(await item('code').getAttribute('aria-selected'), 'true');
    await shown.getByRole('button', { name: 'Обновить' }).click();
    await page.getByRole('status').filter({ hasText: 'Папка «code» не найдена.' }).waitFor();
    await rename(code + '-away', code);
    await shown.getByRole('button', { name: 'Обновить' }).click();
    await shown.getByText('3 репозитория внутри.').waitFor();
    assert.equal(await item('code').getAttribute('aria-expanded'), 'true');

    // The folder is at its place but not the one Flow knew, as after its disk was connected anew: it stays closed until the
    // person points at it. Cancelled or another folder: nothing changes.
    await cp(code, code + '-new', { recursive: true, verbatimSymlinks: true });
    await rename(code, code + '-away');
    await rename(code + '-new', code);
    const again = () => shown.getByRole('button', { name: 'Указать папку заново' });
    await shown.getByRole('button', { name: 'Обновить' }).click();
    await shown.getByText('Папка не найдена').waitFor();
    const { folders: [closed] } = await page.evaluate(generation => window.flow.repos.folders({ generation }), generation);
    assert.deepEqual([closed.state, closed.nodes], ['missing', []]);
    await pick(undefined);
    await again().click();
    await until(page, async () => !document.querySelector('.repos-detail button:disabled'));
    await shown.getByText('Папка не найдена').waitFor();
    await pick(code + '-away');
    await again().click();
    await page.getByRole('status').filter({ hasText: 'Это другая папка.' }).waitFor();
    await shown.getByText('Папка не найдена').waitFor();
    await pick(code);
    await again().click();
    await page.getByRole('status').filter({ hasText: 'Папка снова узнана' }).filter({ hasText: 'Codex больше не видит код' }).waitFor();
    await shown.getByText('3 репозитория внутри.').waitFor();
    const { folders: confirmed } = await page.evaluate(generation => window.flow.repos.folders({ generation }), generation);
    assert.deepEqual(confirmed.map(folder => folder.id), [closed.id]);
    await rm(code + '-away', { recursive: true });

    // A folder that is a repository itself has the same actions, also when it is gone after a restart.
    const single = join(base, 'single');
    await repository(single, { 'main.go': 'package main\n' });
    await pick(single);
    await page.getByRole('button', { name: 'Добавить папку' }).click();
    await shown.getByText('Go 100%').waitFor();
    await shown.getByRole('tab', { name: 'Параметры' }).click();
    await shown.getByRole('button', { name: 'Убрать из списка' }).waitFor();
    await app.close();
    app = undefined;
    await rm(single, { recursive: true });
    await rename(code, code + '-away');
    await open();
    shown = details();
    await item('single').click();
    await shown.getByText('Папка не найдена').waitFor();
    await shown.getByRole('button', { name: 'Убрать из списка' }).click();
    await item('single').waitFor({ state: 'detached' });
    // The confirmed folder was known after the restart too: it is missing now only because it was moved away.
    // One that was already gone when the screen opened comes back with its tree open.
    await item('code').click();
    await shown.getByText('Папка не найдена').waitFor();
    await rename(code + '-away', code);
    await shown.getByRole('button', { name: 'Обновить' }).click();
    await item('docs-site').waitFor();
    assert.equal(await item('code').getAttribute('aria-expanded'), 'true');
    await until(page, async () => document.activeElement?.getAttribute('role') === 'treeitem');

    await item('code').click();
    await shown.getByRole('button', { name: 'Убрать из списка' }).click();
    await page.getByText('Добавьте папку, где лежат ваши репозитории').waitFor();
    assert.ok(existsSync(pay), 'Removing the folder from the list touched the disk');
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
    await rm(base, { recursive: true, force: true });
  }
});
