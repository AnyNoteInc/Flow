import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { continueBranch, editInCopy, fitsNarrow, git, openRepository, personRepository, readRepository, runInCopy, snapshot } from './support/person-repository.mjs';
import { until } from './support/workflow.mjs';

// S8-12: the core of the released application answers for the person's own repository: its history and code, a branch in
// Flow's copy brought up to date with its base, a terminal and a saved command there. The person's folder stays as it was.
test('outside the training profile the core shows the person\'s repository and works in Flow\'s branch of it', { timeout: 120_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-liverepos-'));
  const base = await mkdtemp(join(await realpath(tmpdir()), 'flow-livecode-'));
  const code = join(base, 'code'), shop = join(code, 'shop');
  await mkdir(shop, { recursive: true });
  git(shop, 'init', '-q', '-b', 'main');
  git(shop, 'config', 'user.name', 'Анна');
  git(shop, 'config', 'user.email', 'a@example.invalid');
  await writeFile(join(shop, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', test: 'vitest' } }));
  await writeFile(join(shop, 'total.ts'), 'export const total = 1;\n');
  git(shop, 'add', '.');
  git(shop, 'commit', '-q', '-m', 'Начало');
  await writeFile(join(shop, 'total.ts'), 'export const total = 2;\n');
  let desktop;
  try {
    desktop = await launchCompany(home, await companyPackage());
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    const ask = (channel, input) => page.evaluate(({ channel, input }) => window.flow.repos[channel](input), { channel, input });
    const value = async (channel, input) => { const answer = await ask(channel, input); assert.equal(answer.ok, true, channel + ': ' + answer.reason); return answer.value; };
    await desktop.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, code);
    await until(page, async () => !!(await window.flow.chat.state('main')).generation);
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const folder = (await ask('addFolder', { generation })).folders[0];
    const ref = { generation, folder: folder.id, node: folder.nodes.find(node => node.name === 'shop').id };
    git(shop, 'status');
    const before = await snapshot(shop);

    const log = await value('log', { ...ref, skip: 0 });
    assert.deepEqual(log.commits.map(commit => [commit.subject, commit.author]), [['Начало', 'Анна']]);
    assert.deepEqual((await value('commitFiles', { ...ref, commit: log.commits[0].id })).files.map(file => file.path), ['package.json', 'total.ts']);
    assert.match(JSON.stringify(await value('change', { ...ref, path: 'total.ts' })), /total = 2/);
    assert.equal((await value('file', { ...ref, commit: null, path: 'total.ts' })).text, 'export const total = 2;\n');
    assert.equal((await value('file', { ...ref, commit: log.commits[0].id, path: 'total.ts' })).text, 'export const total = 1;\n');
    assert.deepEqual((await value('refs', ref)).branches.map(branch => branch.name), ['main']);
    assert.equal((await value('stats', ref)).commits, 1);
    assert.equal((await value('activity', ref)).total, 1);
    assert.deepEqual((await value('commandHints', ref)).test, ['npm run test']);
    assert.deepEqual(await ask('log', { ...ref, node: 'a'.repeat(32), skip: 0 }), { ok: false, reason: 'missing' });

    const branch = (await ask('createBranch', { ...ref, name: 'правка/#1', base: 'main' })).created;
    const copy = join(home, 'workspace', 'worktrees', branch);
    const commands = { setup: null, build: 'pwd; echo $((6 * 7))-собрано', test: null };
    assert.equal((await ask('commands', { ...ref, ...commands, build: 'NPM_TOKEN=abcdef123 npm i' })).refused, 'secret');
    assert.deepEqual((await ask('commands', { ...ref, ...commands })).commands, commands);
    const size = { cols: 120, rows: 24 };
    const built = await ask('openTerminal', { ...ref, branch, size, run: 'build' });
    assert.equal(built.ok, true, built.reason);
    await until(page, async ({ generation, id }) => (await window.flow.repos.terminals({ generation })).some(item => item.id === id && item.ended?.code === 0), { generation, id: built.terminal.id });
    const printed = (await ask('attachTerminal', { generation, id: built.terminal.id })).data;
    assert.ok(printed.includes(copy) && printed.includes('42-собрано'), printed);
    // A shell the person types in; it goes with its branch.
    const shell = await ask('openTerminal', { ...ref, branch, size });
    assert.equal(shell.ok, true, shell.reason);
    await page.evaluate(id => window.flow.terminal.input({ id, data: 'echo $HOME > where.txt\r' }), shell.terminal.id);
    await until(page, async ref => (await window.flow.repos.tree({ ...ref, dir: '' })).entries.some(entry => entry.name === 'where.txt'), { ...ref, branch });
    assert.equal((await readFile(join(copy, 'where.txt'), 'utf8')).trim(), join(home, 'state', 'terminal-test'));
    assert.deepEqual(await snapshot(shop), before);

    // The base went on: the branch takes the commit, and the file made in the terminal stays.
    git(shop, 'commit', '-q', '-am', 'Два');
    assert.equal((await ask('branches', ref)).branches[0].outdated, true);
    assert.equal((await ask('updateBranch', { ...ref, branch })).updated, 1);
    assert.equal(await readFile(join(copy, 'total.ts'), 'utf8'), 'export const total = 2;\n');
    assert.deepEqual((await ask('removeBranch', { ...ref, branch })).branches, []);
    assert.deepEqual(await ask('terminals', { generation }), []);
    await assert.rejects(stat(copy), { code: 'ENOENT' });
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
    await rm(base, { recursive: true, force: true });
  }
});

// The same screen as in repository-screen.mjs, in the wiring a person gets.
test('outside the training profile the whole workplace of a repository opens', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livescreen-'));
  const base = await mkdtemp(join(await realpath(tmpdir()), 'flow-livecode-'));
  const { code, shop } = await personRepository(base);
  const before = await snapshot(shop);
  let desktop;
  try {
    desktop = await launchCompany(home, await companyPackage());
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text()); });
    await until(page, async () => !!(await window.flow.chat.state('main')).generation);
    await openRepository(desktop, page, code, 'shop');
    await readRepository(page);
    await editInCopy(page, 'fix/half');
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const [folder] = (await page.evaluate(generation => window.flow.repos.folders({ generation }), generation)).folders;
    const [branch] = (await page.evaluate(ref => window.flow.repos.branches(ref), { generation, folder: folder.id, node: folder.nodes.find(node => node.name === 'shop').id })).branches;
    await runInCopy(page, join(home, 'workspace', 'worktrees', branch.id));
    await continueBranch(page);
    await fitsNarrow(page, 'shop');
    assert.deepEqual(await snapshot(shop), before);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
    await rm(base, { recursive: true, force: true });
  }
});
