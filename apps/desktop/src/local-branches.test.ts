import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { localBranchHandlers } from './local-branches';
import { localFolderHandlers } from './local-folders';

const owner = 'a'.repeat(64);
let base: string, home: string, db: Storage, code: string, remote: string, changes: number, sealed: string[];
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
  sealed = [];
});
afterEach(() => { db.close(); rmSync(base, { recursive: true, force: true }); });

async function setup(local = true, patience?: number) {
  const window = {} as never;
  const folders = localFolderHandlers({
    db, home, owner: generation => generation === 4 ? owner : undefined, window: () => window, user: base,
    dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [code] }) }) as never,
  });
  const branches = localBranchHandlers({ db, home, folders, owner: generation => generation === 4 ? owner : undefined, local, patience,
    changed: () => { changes++; }, sensitive: text => text.includes('token'), sealed: repository => { sealed.push(repository); } });
  const { folders: [folder] } = await folders.handlers['repos.addFolder']({ generation: 4 });
  const node = folder!.nodes.find(item => item.name === 'api')!;
  return { core: folders, folders: folders.handlers, h: branches.handlers, session: branches.session, ref: { generation: 4, folder: folder!.id, node: node.id } };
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
/** A branch with a commit that was never sent, a card that waits to push it and the perimeter off. */
async function working(patience?: number) {
  const all = await setup(true, patience);
  const { h, ref } = all;
  const id = (await h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).created!;
  const branch = { ...ref, branch: id };
  await h['repos.write']({ ...branch, path: 'new.txt', text: 'x\n', version: null });
  const commit = (await h['repos.commit']({ ...branch, message: 'Новый', author })).committed!;
  await h['repos.push'](branch);
  expect((await h['repos.perimeter']({ ...ref, perimeter: false })).perimeter).toBe(false);
  const [card] = h['inbox.pushes']({ generation: 4 });
  const approve = () => h['inbox.decidePush']({ generation: 4, id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' });
  return { ...all, id, branch, commit, approve, row: () => db.branches.find(ref.folder, 'api')! };
}
const copyOf = (id: string) => join(home, 'workspace', 'worktrees', id);
const sent = () => { try { return git(remote, 'rev-parse', '-q', '--verify', 'refs/heads/fix/one').trim(); } catch { return undefined; } };

it('gives a restored folder back with its branches and unsent commits, and its code to Codex only after a new consent', async () => {
  const { h, ref, id, commit, approve, row } = await working();
  const repository = row().id;
  cpSync(code, join(base, 'restored'), { recursive: true });
  rmSync(code, { recursive: true });
  renameSync(join(base, 'restored'), code);
  expect((await h['repos.confirmFolder']({ generation: 4, folder: ref.folder }))).toMatchObject({ confirmed: true, folders: [{ id: ref.folder, state: 'ready' }] });
  expect(row()).toMatchObject({ id: repository, perimeter: true });
  expect(sealed).toEqual([repository]);
  expect(await h['repos.branches'](ref)).toMatchObject({ perimeter: true, branches: [{ id, name: 'fix/one', head: commit, ahead: 1, state: 'ready', pending: true }] });
  expect(git(copyOf(id), 'rev-parse', 'HEAD').trim()).toBe(commit);
  // The same repository: a new branch, the push that waited and a new consent work as before.
  expect((await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })).created).toBeDefined();
  expect(await approve()).toEqual({ state: 'pushed' });
  expect(sent()).toBe(commit);
  expect((await h['repos.perimeter']({ ...ref, perimeter: false })).perimeter).toBe(false);
});

it('keeps the old branches apart from another repository at the same place', async () => {
  const { h, ref, id, branch, commit, approve, row } = await working();
  rmSync(code, { recursive: true });
  const api = join(code, 'api');
  mkdirSync(api, { recursive: true });
  git(api, 'init', '-q', '-b', 'main');
  writeFileSync(join(api, 'other.txt'), 'other\n');
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'Другой');
  // The very same remote: only the history tells the repositories apart.
  git(api, 'remote', 'add', 'origin', 'file://' + remote);
  // Not confirmed yet: closed as before.
  await expect(h['repos.branches'](ref)).rejects.toThrow();
  expect((await h['repos.confirmFolder']({ generation: 4, folder: ref.folder })).confirmed).toBe(true);
  expect(row().perimeter).toBe(true);
  expect(await approve()).toEqual({ state: 'stale' });
  expect((await h['repos.push'](branch)).refused).toBe('other');
  expect(sent()).toBeUndefined();
  expect((await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })).refused).toBe('other');
  // The flag would open the old code, not that of the repository the person sees.
  expect(await h['repos.perimeter']({ ...ref, perimeter: false })).toMatchObject({ refused: 'other', perimeter: true });
  expect(await h['repos.branches'](ref)).toMatchObject({ bases: ['main'], branches: [{ id, head: commit, ahead: 1, state: 'ready' }] });
  expect(git(copyOf(id), 'log', '--format=%s').trim().split('\n')).toEqual(['Новый', 'Начало']);
  // Without the old branches the place is the new repository's.
  await h['repos.removeBranch'](branch);
  expect(readFileSync(join(api, 'other.txt'), 'utf8')).toBe('other\n');
  const made = await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' });
  expect((await h['repos.tree']({ ...ref, branch: made.created!, dir: '' })).entries).toEqual([{ name: 'other.txt', kind: 'file' }]);
  expect((await h['repos.perimeter']({ ...ref, perimeter: false })).perimeter).toBe(false);
});

it('keeps the branches of a repository that is not in the confirmed folder until it is back', async () => {
  const { folders, h, ref, id, branch, commit, approve, row } = await working();
  renameSync(code, join(base, 'away'));
  mkdirSync(code);
  expect(await h['repos.confirmFolder']({ generation: 4, folder: ref.folder })).toMatchObject({ confirmed: true, folders: [{ repositories: 0 }] });
  expect(row().perimeter).toBe(true);
  for (const call of [() => h['repos.branches'](ref), () => h['repos.push'](branch), () => h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })])
    await expect(call()).rejects.toThrow('Unknown repository');
  expect(await approve()).toEqual({ state: 'stale' });
  expect(sent()).toBeUndefined();
  expect((await h['repos.removeFolder']({ generation: 4, folder: ref.folder })).refused).toBe('branches');
  expect(git(copyOf(id), 'rev-parse', 'HEAD').trim()).toBe(commit);
  // The repository is back in the folder: its branch is there with the commit.
  renameSync(join(base, 'away', 'api'), join(code, 'api'));
  await folders['repos.scanFolder']({ generation: 4, folder: ref.folder });
  expect((await h['repos.branches'](ref)).branches).toMatchObject([{ id, head: commit, ahead: 1 }]);
  await h['repos.removeBranch'](branch);
  expect(readdirSync(join(home, 'workspace', 'repos'))).toEqual([]);
});

it('does not turn the perimeter off by a consent given before the folder was confirmed anew', async () => {
  const { core, h, ref, row } = await working();
  await h['repos.perimeter']({ ...ref, perimeter: true });
  const folder = db.folders.get(ref.folder)!;
  // The folder gets a new identity while the repository is still being looked at.
  const { inspection } = core;
  core.inspection = async work => { const read = await inspection(work); db.folders.confirm(folder, 'c'.repeat(64)); return read; };
  await expect(h['repos.perimeter']({ ...ref, perimeter: false })).rejects.toThrow('Folder changed');
  expect(row().perimeter).toBe(true);
});

/** Another repository in the place of the old one; the folder the person added stays the same. */
function replaceApi() {
  const api = join(code, 'api');
  rmSync(api, { recursive: true });
  mkdirSync(api);
  git(api, 'init', '-q', '-b', 'main');
  writeFileSync(join(api, 'other.txt'), 'other\n');
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'Другой');
}

it.each([true, false])('does not carry the consent over to another repository put in the place inside the folder (noticed before: %s)', async noticed => {
  const { h, ref, branch, row } = await working();
  replaceApi();
  if (noticed) expect(await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })).toMatchObject({ refused: 'other', perimeter: true });
  await h['repos.removeBranch'](branch);
  expect(sealed).toEqual([row().id]);
  expect(await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' })).toMatchObject({ perimeter: true, branches: [{ name: 'fix/two' }] });
});

it('keeps the consent when the last branch of the same repository is removed', async () => {
  const { h, branch, row } = await working();
  await h['repos.removeBranch'](branch);
  expect(row().perimeter).toBe(false);
  expect(sealed).toEqual([]);
});

it.each(['before', 'after'])('takes nothing from a folder put in the place of the picked one %s its repository is copied', async when => {
  const { core, h, ref } = await setup();
  await h['repos.perimeter']({ ...ref, perimeter: false });
  const { inspection } = core;
  const swap = () => { renameSync(code, join(base, 'away')); mkdirSync(join(code, 'api'), { recursive: true }); replaceApi(); };
  core.inspection = async work => {
    core.inspection = inspection;
    if (when === 'before') swap();
    const done = await inspection(work);
    swap();
    return done;
  };
  await expect(h['repos.createBranch']({ ...ref, name: 'fix/one', base: 'main' })).rejects.toThrow('Unknown repository');
  expect(db.branches.inFolder(ref.folder)).toBe(0);
  const clones = join(home, 'workspace', 'repos');
  expect(existsSync(clones) ? readdirSync(clones) : []).toEqual([]);
});

it.each(['gone', 'elsewhere'])('asks for the consent anew when the clone of the old branches is %s', async clone => {
  const { h, ref, id, row } = await working();
  replaceApi();
  if (clone === 'gone') rmSync(join(home, 'workspace', 'repos'), { recursive: true });
  else db.setSettings('data', { ...db.getSettings('data'), workspace: 'workspace-alt' });
  const made = await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' });
  expect(made).toMatchObject({ perimeter: true, created: expect.any(String) });
  expect(sealed).toEqual([row().id]);
  if (clone === 'elsewhere') expect(existsSync(copyOf(id))).toBe(true);
});

it('keeps the consent when the last branch is removed twice at once, and closes it when it asks again over another repository', async () => {
  const { h, ref, branch, row } = await working();
  await Promise.all([h['repos.removeBranch'](branch), h['repos.removeBranch'](branch).catch(() => undefined)]);
  expect(row().perimeter).toBe(false);
  await h['repos.createBranch']({ ...ref, name: 'fix/two', base: 'main' });
  replaceApi();
  expect(await h['repos.perimeter']({ ...ref, perimeter: false })).toMatchObject({ refused: 'other', perimeter: true });
  expect(sealed).toEqual([row().id]);
});

it('removes the last branch of a folder that is gone or does not answer, and says the code is closed', async () => {
  const { core, h, ref, branch, row } = await working(200);
  const { at } = core;
  core.at = () => new Promise(() => {});
  renameSync(code, join(base, 'away'));
  expect(await h['repos.removeBranch'](branch)).toMatchObject({ perimeter: true, branches: [] });
  expect([row().perimeter, db.branches.inFolder(ref.folder)]).toEqual([true, 0]);
  core.at = at;
});
