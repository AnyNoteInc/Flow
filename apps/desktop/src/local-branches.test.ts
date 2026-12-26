import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { localBranchHandlers } from './local-branches';
import { localFolderHandlers } from './local-folders';

const owner = 'a'.repeat(64);
let base: string, home: string, db: Storage, code: string, remote: string, changes: number;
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
});
afterEach(() => { db.close(); rmSync(base, { recursive: true, force: true }); });

async function setup(local = true) {
  const window = {} as never;
  const folders = localFolderHandlers({
    db, home, owner: generation => generation === 4 ? owner : undefined, window: () => window, user: base,
    dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [code] }) }) as never,
  });
  const branches = localBranchHandlers({ db, home, folders, owner: generation => generation === 4 ? owner : undefined, local,
    changed: () => { changes++; }, sensitive: text => text.includes('token') });
  const { folders: [folder] } = await folders.handlers['repos.addFolder']({ generation: 4 });
  const node = folder!.nodes.find(item => item.name === 'api')!;
  return { folders: folders.handlers, h: branches.handlers, session: branches.session, ref: { generation: 4, folder: folder!.id, node: node.id } };
}

it('makes a branch in Flow\'s own copy, edits and commits there, and pushes only the approved commit', async () => {
  const { folders, h, session, ref } = await setup();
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
  const committed = await h['repos.commit']({ ...branch, message: 'Исправить', author: { name: 'Виктор', email: 'v@example.invalid' } });
  expect(committed.committed).toMatch(/^[0-9a-f]{40}$/);
  expect(committed.branches[0]).toMatchObject({ name: 'fix/one', ahead: 1, changes: 0, state: 'ready', pending: false });
  // The person's own repository stays as it was.
  expect(git(person, 'status', '--porcelain') + git(person, 'for-each-ref')).toBe(before);
  // The working copy is the one a chat session in the branch gets.
  expect((await session(id))?.copy.path).toContain(join('workspace', 'worktrees', id));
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

  await h['repos.removeBranch'](branch);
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
