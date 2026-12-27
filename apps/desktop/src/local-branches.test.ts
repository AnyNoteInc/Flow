import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { localBranchHandlers } from './local-branches';
import { localFolderHandlers } from './local-folders';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

const owner = 'a'.repeat(64);
let base: string, home: string, db: Storage, code: string, remote: string, changes: number, left: string[];
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-local-branches-')));
  home = join(base, 'flow');
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  code = join(base, 'code');
  const api = join(code, 'api');
  mkdirSync(api, { recursive: true });
  git(api, 'init', '-q', '-b', 'main');
  writeFileSync(join(api, 'main.go'), 'package main\n');
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'Начало');
  git(api, 'config', 'user.name', 'Виктор');
  git(api, 'config', 'user.email', 'v@example.invalid');
  remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', remote);
  git(api, 'remote', 'add', 'origin', 'file://' + remote);
  changes = 0;
  left = [];
});
afterEach(() => { db.close(); rmSync(base, { recursive: true, force: true }); });

async function setup(local = true) {
  const window = {} as never;
  const folders = localFolderHandlers({
    db, home, owner: generation => generation === 4 ? owner : undefined, window: () => window, user: base,
    dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [code] }) }) as never,
  });
  const branches = localBranchHandlers({ db, home, folders, owner: generation => generation === 4 ? owner : undefined, local,
    changed: () => { changes++; }, sensitive: text => text.includes('hunter2'), leaving: async id => { left.push(id); } });
  const { folders: [folder] } = await folders.handlers['repos.addFolder']({ generation: 4 });
  const node = folder!.nodes.find(item => item.name === 'api')!;
  return { folders: folders.handlers, h: branches.handlers, place: branches.place, ref: { generation: 4, folder: folder!.id, node: node.id } };
}

it('makes a branch in Flow\'s own copy, edits and commits there, and pushes only the approved commit', async () => {
  const { folders, h, place, ref } = await setup();
  const person = join(code, 'api');
  const before = git(person, 'status', '--porcelain') + git(person, 'for-each-ref');
  await expect(h['repos.branches']({ ...ref, generation: 1 })).rejects.toThrow();
  const first = await h['repos.branches'](ref);
  expect(first).toMatchObject({ perimeter: true, bases: ['main'], branches: [], remote: 'file://' + remote, author: { name: 'Виктор' } });
  const created = await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' });
  expect(created.created).toBeDefined();
  expect((await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).refused).toBe('exists');
  expect((await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'nope' })).refused).toBe('base');
  const id = created.created!;
  const branch = { ...ref, branch: id };
  expect((await h['repos.tree']({ ...branch, dir: '' })).entries).toEqual([{ name: 'main.go', kind: 'file' }]);
  const file = await h['repos.read']({ ...branch, path: 'main.go' });
  if (file.kind !== 'text') throw new Error(file.kind);
  expect(await h['repos.write']({ ...branch, path: 'main.go', text: 'package main // fix\n', version: file.version })).toMatchObject({ saved: true });
  // A save over a version that changed keeps the disk text and hands it back.
  const conflict = await h['repos.write']({ ...branch, path: 'main.go', text: 'mine\n', version: file.version });
  expect(conflict).toMatchObject({ saved: false, current: { kind: 'text', text: 'package main // fix\n' } });
  expect((await h['repos.push'](branch)).refused).toBe('nothing');
  // What a commit would take, before it is made (S8-12).
  expect(await h['repos.branchChanges'](branch)).toMatchObject({ ok: true, value: { files: [{ path: 'main.go', status: 'modified' }], truncated: false } });
  expect(await h['repos.branchDiff']({ ...branch, path: 'main.go' })).toMatchObject({ ok: true, value: { kind: 'text', text: expect.stringContaining('+package main // fix') as string } });
  expect(await h['repos.branchDiff']({ ...branch, path: 'other.go' })).toEqual({ ok: false, reason: 'gone' });
  expect(await h['repos.branchFind']({ ...branch, query: 'MAIN' })).toMatchObject({ ok: true, value: { files: ['main.go'], total: 1 } });
  expect(await h['repos.branchChanges']({ ...branch, branch: randomUUID() })).toEqual({ ok: false, reason: 'missing' });
  const committed = await h['repos.commit']({ ...branch, message: 'Исправить', author: { name: 'Виктор', email: 'v@example.invalid' } });
  expect(committed.committed).toMatch(/^[0-9a-f]{40}$/);
  expect(committed.branches[0]).toMatchObject({ name: 'fix/one', ahead: 1, changes: 0, state: 'ready', pending: false });
  // The person's own repository stays as it was.
  expect(git(person, 'status', '--porcelain') + git(person, 'for-each-ref')).toBe(before);
  // A terminal of the branch opens in its working copy; one asked for under another folder does not.
  expect(await place({ branch: id, folder: ref.folder })).toMatchObject({ title: 'fix/one', copy: { path: expect.stringContaining(join('workspace', 'worktrees', id)) as string } });
  expect(await place({ branch: id, folder: randomUUID() })).toBeUndefined();
  // A folder with branches is not removed.
  expect((await folders['repos.removeFolder']({ generation: 4, folder: ref.folder })).refused).toBe('branches');

  expect((await h['repos.push'](branch)).branches[0]!.pending).toBe(true);
  expect((await h['repos.push'](branch)).refused).toBe('pending');
  expect(changes).toBe(1);
  const [card] = h['inbox.pushes']({ generation: 4 });
  expect(card).toMatchObject({ status: 'pending', push: { name: 'fix/one', commit: committed.committed, remote: 'file://' + remote,
    commits: [{ subject: 'Исправить' }], files: [{ path: 'main.go' }] } });
  expect(h['inbox.pushes']({ generation: 1 })).toEqual([]);
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: 'f'.repeat(64), decision: 'approve' })).toEqual({ state: 'stale' });
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' })).toEqual({ state: 'pushed' });
  expect(git(remote, 'rev-parse', 'refs/heads/fix/one').trim()).toBe(committed.committed);
  expect(h['inbox.pushes']({ generation: 4 })).toEqual([]);
  expect((await h['repos.branches'](ref)).branches[0]!.pushed?.commit).toBe(committed.committed);
  expect(readFileSync(join(person, 'main.go'), 'utf8')).toBe('package main\n');

  expect((await h['repos.push'](branch)).refused).toBe('nothing');

  await h['repos.removeBranch'](branch);
  expect(left).toEqual([id]);
  expect((await h['repos.branches'](ref)).branches).toEqual([]);
  expect((await folders['repos.removeFolder']({ generation: 4, folder: ref.folder })).folders).toEqual([]);
});

it('drops a push whose commit or remote changed after the card was made', async () => {
  const { h, ref } = await setup();
  const id = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  const branch = { ...ref, branch: id };
  const author = { name: 'Виктор', email: 'v@example.invalid' };
  const write = async (text: string) => {
    const file = await h['repos.read']({ ...branch, path: 'main.go' });
    await h['repos.write']({ ...branch, path: 'main.go', text, version: file.kind === 'text' ? file.version : null });
  };
  await write('one\n');
  await h['repos.commit']({ ...branch, message: 'Один', author });
  await h['repos.push'](branch);
  let [card] = h['inbox.pushes']({ generation: 4 });
  // A new commit after the card: the card no longer says what would go.
  await write('two\n');
  await h['repos.commit']({ ...branch, message: 'Два', author });
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' })).toEqual({ state: 'stale' });
  expect(h['inbox.pushes']({ generation: 4 })).toEqual([]);
  // The remote changed in the person's repository.
  await h['repos.push'](branch);
  [card] = h['inbox.pushes']({ generation: 4 });
  git(join(code, 'api'), 'remote', 'set-url', 'origin', 'file://' + join(base, 'other.git'));
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' })).toEqual({ state: 'stale' });
  expect(() => git(remote, 'rev-parse', '--verify', '-q', 'refs/heads/fix/one')).toThrow();
  // Another address that the card would show the same way (it leaves out what follows `?`): the digest tells them apart.
  git(join(code, 'api'), 'remote', 'set-url', 'origin', 'file://' + remote);
  await h['repos.push'](branch);
  [card] = h['inbox.pushes']({ generation: 4 });
  git(join(code, 'api'), 'remote', 'set-url', 'origin', 'file://' + remote + '?other');
  expect((await h['repos.branches'](ref)).remote).toBe(card!.push.remote);
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' })).toEqual({ state: 'stale' });
  expect(() => git(remote, 'rev-parse', '--verify', '-q', 'refs/heads/fix/one')).toThrow();
  // A rejected card pushes nothing.
  git(join(code, 'api'), 'remote', 'set-url', 'origin', 'file://' + remote);
  await h['repos.push'](branch);
  [card] = h['inbox.pushes']({ generation: 4 });
  expect(await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'reject' })).toEqual({ state: 'rejected' });
  expect(() => git(remote, 'rev-parse', '--verify', '-q', 'refs/heads/fix/one')).toThrow();
});

it('outside training refuses a remote that is a folder of this computer', async () => {
  const { h, ref } = await setup(false);
  expect((await h['repos.branches'](ref)).remote).toBeNull();
  const id = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  const branch = { ...ref, branch: id };
  await h['repos.write']({ ...branch, path: 'new.txt', text: 'x\n', version: null });
  await h['repos.commit']({ ...branch, message: 'Новый', author: { name: 'Виктор', email: 'v@example.invalid' } });
  expect((await h['repos.push'](branch)).refused).toBe('remote');
  expect((await h['repos.perimeter']({ ...ref, perimeter: false })).perimeter).toBe(false);
});

it('removes branches by its own record when the repository is gone, and a folder only with its branches once asked', async () => {
  const { h, ref } = await setup();
  const first = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  const second = (await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })).created!;
  const author = { name: 'Виктор', email: 'v@example.invalid' };
  for (let index = 0; index < 3; index++) {
    await h['repos.write']({ ...ref, branch: second, path: 'f' + index + '.txt', text: index + '\n', version: null });
    await h['repos.commit']({ ...ref, branch: second, message: 'Шаг ' + index, author });
  }
  await h['repos.push']({ ...ref, branch: second });
  const [card] = h['inbox.pushes']({ generation: 4 });
  expect(card!.push.total).toEqual({ commits: 3, files: 3 });
  // The person moves the repository away: the branch is still removed, the clone stays for the other one.
  const clone = join(home, 'workspace', 'repos');
  rmSync(join(code, 'api'), { recursive: true, force: true });
  expect(await h['repos.branches'](ref)).toMatchObject({ bases: [], remote: null, branches: [{ name: 'fix/one' }, { name: 'fix/two' }] });
  await h['repos.removeBranch']({ ...ref, branch: first });
  expect(readdirSync(clone)).toHaveLength(1);
  expect(h['inbox.pushes']({ generation: 4 })).toHaveLength(1);
  expect((await h['repos.removeFolder']({ generation: 4, folder: ref.folder })).refused).toBe('branches');
  expect(await h['repos.removeFolder']({ generation: 1, folder: ref.folder, branches: true }).catch(() => 'refused')).toBe('refused');
  expect((await h['repos.removeFolder']({ generation: 4, folder: ref.folder, branches: true })).folders).toEqual([]);
  expect(readdirSync(clone)).toEqual([]);
  expect(readdirSync(join(home, 'workspace', 'worktrees'))).toEqual([]);
  expect(h['inbox.pushes']({ generation: 4 })).toEqual([]);
});

it('leaves no clone behind when the first branch cannot be made', async () => {
  const { h, ref } = await setup();
  expect((await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'nope' })).refused).toBe('base');
  expect(readdirSync(join(home, 'workspace', 'repos'))).toEqual([]);
});

it('removes a branch asked twice at once only once, and keeps the clone for the other branch', async () => {
  const { h, ref } = await setup();
  const first = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' });
  await Promise.all([h['repos.removeBranch']({ ...ref, branch: first }), h['repos.removeBranch']({ ...ref, branch: first })].map(item => item.catch(() => undefined)));
  expect((await h['repos.branches'](ref)).branches).toMatchObject([{ name: 'fix/two', state: 'ready' }]);
  expect(readdirSync(join(home, 'workspace', 'repos'))).toHaveLength(1);
});

const author = { name: 'Виктор', email: 'v@example.invalid' };
it('works in a branch the repository has, under its name, and the card says what else would go (S8-12)', async () => {
  const { h, ref } = await setup();
  const person = join(code, 'api');
  git(person, 'push', '-q', 'origin', 'main');
  git(person, 'fetch', '-q', 'origin');
  git(person, 'checkout', '-q', '-b', 'правка/#7');
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Ещё не на сервере');
  expect((await h['repos.branches'](ref)).bases).toEqual(['main', 'правка/#7']);
  const id = (await h['repos.createBranch']({ ...ref, name: 'правка/#7', base: 'правка/#7' })).created!;
  const branch = { ...ref, branch: id };
  await h['repos.write']({ ...branch, path: 'new.txt', text: 'x\n', version: null });
  const committed = await h['repos.commit']({ ...branch, message: 'Моё', author });
  const row = committed.branches[0]!;
  expect(row).toMatchObject({ name: 'правка/#7', base: 'правка/#7', baseRemote: null, ahead: 1, outdated: false });
  await h['repos.push'](branch);
  const [card] = h['inbox.pushes']({ generation: 4 });
  expect(card!.push).toMatchObject({ commits: [{ subject: 'Моё' }], total: { commits: 1, files: 1 }, hidden: 1, server: 'new' });
  await h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' });
  // The next one carries only what came after, to a branch the server has.
  await h['repos.write']({ ...branch, path: 'two.txt', text: 'x\n', version: null });
  await h['repos.commit']({ ...branch, message: 'Ещё моё', author });
  await h['repos.push'](branch);
  expect(h['inbox.pushes']({ generation: 4 })[0]!.push).toMatchObject({ hidden: 0, server: 'update' });
  // The command on the screen takes the branch into the person's own repository. They are on it, so it is a pull.
  expect(row.fetch).toContain(' pull --ff-only ');
  execFileSync('/bin/sh', ['-c', row.fetch!], { cwd: base, env, stdio: 'pipe' });
  expect(git(person, 'log', '-1', '--format=%s').trim()).toBe('Ещё моё');
});

it('opens a branch only a remote has, and names what git cannot do', async () => {
  const { h, ref } = await setup();
  git(join(code, 'api'), 'update-ref', 'refs/remotes/origin/team/theirs', 'HEAD');
  const refused = async (name: string, from: string, at?: string) => (await h['repos.createBranch']({ ...ref, name, base: from, ...at && { remote: at } })).refused;
  expect(await refused('a b', 'main')).toBe('name');
  expect(await refused('x', '-x')).toBe('base');
  expect(await refused('x', 'team/theirs')).toBe('base');
  expect(await refused('x', 'team/theirs', '../origin')).toBe('base');
  const made = await h['repos.createBranch']({ ...ref, name: 'team/theirs', base: 'team/theirs', remote: 'origin' });
  expect(made.branches).toMatchObject([{ id: made.created, base: 'team/theirs', baseRemote: 'origin', state: 'ready' }]);
  expect(await refused('team', 'main')).toBe('overlap');
  expect(await refused('TEAM/theirs', 'main')).toBe('exists');
  expect((await h['repos.branches'](ref)).branches).toHaveLength(1);
});

it('says that the base went on and brings it into the branch, signing a merge with a name it has', async () => {
  const { h, ref } = await setup();
  const person = join(code, 'api');
  const id = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  const branch = { ...ref, branch: id };
  expect(await h['repos.updateBranch'](branch)).toMatchObject({ updated: 0 });
  writeFileSync(join(person, 'later.txt'), 'x\n');
  git(person, 'add', '.');
  git(person, 'commit', '-q', '-m', 'Позже');
  expect((await h['repos.branches'](ref)).branches[0]).toMatchObject({ outdated: true, ahead: 0 });
  const updated = await h['repos.updateBranch'](branch);
  expect(updated).toMatchObject({ updated: 1, branches: [{ outdated: false, changes: 0 }] });
  expect(await h['repos.read']({ ...branch, path: 'later.txt' })).toMatchObject({ kind: 'text', text: 'x\n' });
  const before = await h['repos.read']({ ...branch, path: 'main.go' });
  await h['repos.write']({ ...branch, path: 'main.go', text: 'mine\n', version: before.kind === 'text' ? before.version : null });
  writeFileSync(join(person, 'main.go'), 'theirs\n');
  git(person, 'commit', '-q', '-am', 'Та же строка');
  expect((await h['repos.updateBranch'](branch)).refused).toBe('changes');
  await h['repos.commit']({ ...branch, message: 'Моё', author });
  expect((await h['repos.updateBranch'](branch)).refused).toBe('conflict');
  expect(await h['repos.read']({ ...branch, path: 'main.go' })).toMatchObject({ text: 'mine\n' });
  await expect(h['repos.updateBranch']({ ...branch, generation: 1 })).rejects.toThrow();
});

it('keeps the commands the person saves, and none that holds a token', async () => {
  const { h, place, ref } = await setup();
  expect((await h['repos.branches'](ref)).commands).toEqual({ setup: null, build: null, test: null });
  const commands = { setup: 'pnpm install', build: 'NODE_ENV=production pnpm build --token-file=.npmrc', test: 'API_KEY=$API_KEY pnpm test' };
  expect(await h['repos.commands']({ ...ref, ...commands })).toMatchObject({ commands });
  for (const text of ['NPM_TOKEN=abcdef123 pnpm install', 'curl https://u:pass@host/x', 'echo hunter2', 'mvn -Dsonar.token="abc123" test'])
    expect(await h['repos.commands']({ ...ref, setup: null, build: text, test: null }), text).toMatchObject({ refused: 'secret', commands });
  const id = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  expect((await place({ branch: id, folder: ref.folder }))?.commands).toEqual(commands);
  expect(await h['repos.commands']({ ...ref, setup: null, build: null, test: null })).toMatchObject({ commands: { setup: null, build: null, test: null }, branches: [{ id }] });
});
