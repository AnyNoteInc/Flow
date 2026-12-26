import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runWorkingCopy, workingChanges } from './changes.js';
import {
  branchCopy, branchOutgoing, branchState, branchWorktree, commitBranch, createBranch, listFolder, localClone, personBranches, pushBranch, pushTarget, pushable,
  readBranchFile, removeBranch, syncClone, writeBranchFile, type BranchHome,
} from './local-branches.js';

let base: string, root: string, home: BranchHome, remote: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
const repository = randomUUID();
/** Everything in the person's Git folder, by name, size and time: a sync must leave it as it was. */
function snapshot(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(item => {
    const full = join(path, item.name);
    return item.isDirectory() ? snapshot(full) : [`${full} ${statSync(full).size} ${statSync(full).mtimeMs}`];
  }).sort();
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-branches-')));
  root = join(base, 'code');
  const flow = join(base, 'flow');
  home = { flow, workspace: join(flow, 'workspace'), quiet: join(flow, 'workspace', 'git-home') };
  mkdirSync(home.quiet, { recursive: true });
  const path = join(root, 'pay-api');
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  writeFileSync(join(path, 'Refund.java'), 'class Refund {}\n');
  mkdirSync(join(path, 'src'));
  writeFileSync(join(path, 'src', 'a.txt'), 'one\n');
  symlinkSync('/etc/passwd', join(path, 'passwd'));
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'Начало');
  git(path, 'branch', 'feature/refund');
  remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', remote);
  git(path, 'remote', 'add', 'origin', 'file://' + remote);
  git(path, 'config', 'user.name', 'Виктор');
  git(path, 'config', 'user.email', 'v@example.invalid');
  // A stranger's settings: a filter on every file. The sync runs none of them.
  git(path, 'config', 'filter.evil.clean', `touch ${join(base, 'ran')}`);
  git(path, 'config', 'filter.evil.smudge', `touch ${join(base, 'ran')}`);
  writeFileSync(join(path, '.git', 'info', 'attributes'), '* filter=evil\n');
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

it('fills Flow\'s clone from the person\'s repository without writing to it or running its programs', async () => {
  const person = join(root, 'pay-api');
  const before = snapshot(join(person, '.git'));
  const synced = await syncClone(home, root, 'pay-api', repository, true);
  expect(synced).toMatchObject({ ok: true, bases: ['feature/refund', 'main'], author: { name: 'Виктор', email: 'v@example.invalid' } });
  expect(synced.ok && synced.remote?.url).toBe('file://' + remote);
  expect(snapshot(join(person, '.git'))).toEqual(before);
  expect(existsSync(join(base, 'ran'))).toBe(false);
  // A new commit of the person's comes with the next sync; a branch they removed goes.
  writeFileSync(join(person, 'src', 'a.txt'), 'two\n');
  git(person, '-c', 'filter.evil.clean=cat', 'commit', '-q', '-am', 'Второй');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await syncClone(home, root, 'pay-api', repository, true)).toMatchObject({ ok: true, bases: ['main'] });
  const clone = localClone(home, repository);
  expect(git(clone, 'log', '-1', '--format=%s', 'refs/remotes/local/main').trim()).toBe('Второй');
  expect(git(clone, 'for-each-ref', 'refs/remotes/local').split('\n').filter(Boolean)).toHaveLength(1);
  // Without a new commit no bundle is made at all.
  expect(await syncClone(home, root, 'pay-api', repository, true)).toMatchObject({ ok: true });
  expect(existsSync(join(clone, '.git', 'flow-sync.bundle'))).toBe(false);
});

it('makes a branch with its own working copy, saves files without losing a change on disk, commits and pushes', async () => {
  await syncClone(home, root, 'pay-api', repository, true);
  const branch = randomUUID();
  const made = await createBranch(home, repository, branch, 'fix/refund', 'main');
  expect(made.ok).toBe(true);
  const copy = (await branchCopy(home, repository, branch))!;
  expect(copy.path).toBe(branchWorktree(home, branch));
  // The changes panel and the terminal find the copy the way they find a run's.
  expect(await runWorkingCopy(home.flow, 'workspace', branch)).toEqual(copy);
  expect(await createBranch(home, repository, randomUUID(), 'fix/refund', 'main')).toMatchObject({ ok: false, reason: 'exists' });
  expect(await createBranch(home, repository, randomUUID(), 'other', 'gone')).toMatchObject({ ok: false, reason: 'base' });
  // A link of the repository is a plain file here: nothing reads /etc/passwd through it.
  expect(statSync(join(copy.path, 'passwd')).isFile()).toBe(true);
  expect(readFileSync(join(copy.path, 'passwd'), 'utf8')).toBe('/etc/passwd');

  expect((await listFolder(copy, '')).entries.map(entry => `${entry.kind}:${entry.name}`)).toEqual(['folder:src', 'file:passwd', 'file:Refund.java']);
  const opened = await readBranchFile(copy, 'src/a.txt');
  expect(opened).toMatchObject({ kind: 'text', text: 'one\n' });
  const version = opened.kind === 'text' ? opened.version : '';
  const saved = await writeBranchFile(copy, 'src/a.txt', 'mine\n', version);
  expect(saved.saved).toBe(true);
  // The agent changes the file meanwhile: a save over the old version writes nothing and shows what is there now.
  writeFileSync(join(copy.path, 'src', 'a.txt'), 'agent\n');
  const stale = await writeBranchFile(copy, 'src/a.txt', 'mine again\n', saved.saved ? saved.version : '');
  expect(stale).toMatchObject({ saved: false, current: { kind: 'text', text: 'agent\n' } });
  expect(readFileSync(join(copy.path, 'src', 'a.txt'), 'utf8')).toBe('agent\n');
  expect(await writeBranchFile(copy, 'src/new/b.txt', 'new\n', null)).toMatchObject({ saved: true });
  expect(await writeBranchFile(copy, 'src/new/b.txt', 'again\n', null)).toMatchObject({ saved: false, current: { kind: 'text', text: 'new\n' } });

  expect(await branchState(home, copy, 'main')).toMatchObject({ ahead: 0, changes: 2 });
  const author = { name: 'Виктор', email: 'v@example.invalid' };
  const committed = await commitBranch(home, copy, 'Исправить возврат', author);
  expect(committed.ok).toBe(true);
  expect(await commitBranch(home, copy, 'Пусто', author)).toMatchObject({ ok: false, reason: 'nothing' });
  const state = await branchState(home, copy, 'main');
  expect(state).toMatchObject({ ahead: 1, changes: 0 });
  expect(git(copy.path, 'log', '-1', '--format=%an <%ae> %s').trim()).toBe('Виктор <v@example.invalid> Исправить возврат');
  const outgoing = await branchOutgoing(home, copy, 'main', state.head!);
  expect(outgoing.commits.map(item => item.subject)).toEqual(['Исправить возврат']);
  expect(outgoing.files.map(item => `${item.status}:${item.path}`).sort()).toEqual(['added:src/new/b.txt', 'modified:src/a.txt']);
  // The person's own copy has none of it.
  expect(git(join(root, 'pay-api'), 'branch', '--list').trim()).toBe('feature/refund\n* main'.replace('\n', '\n'));
  expect(readFileSync(join(root, 'pay-api', 'src', 'a.txt'), 'utf8')).toBe('one\n');

  expect(await pushBranch(home, repository, 'file://' + remote, 'fix/refund', state.head!, base)).toMatchObject({ ok: false });
  expect(await pushBranch(home, repository, 'file://' + remote, 'fix/refund', state.head!, base, true)).toEqual({ ok: true });
  expect(git(remote, 'rev-parse', 'refs/heads/fix/refund').trim()).toBe(state.head);
  expect(existsSync(join(base, 'ran'))).toBe(false);

  await removeBranch(home, repository, branch, 'fix/refund', true);
  expect(existsSync(copy.path)).toBe(false);
  expect(existsSync(localClone(home, repository))).toBe(false);
});

it('reads and writes no file through a link and nothing inside .git', async () => {
  await syncClone(home, root, 'pay-api', repository, true);
  const branch = randomUUID();
  await createBranch(home, repository, branch, 'links', 'main');
  const copy = (await branchCopy(home, repository, branch))!;
  symlinkSync(join(base, 'outside'), join(copy.path, 'out'));
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside', 'secret.txt'), 'secret\n');
  expect(await readBranchFile(copy, 'out/secret.txt')).toEqual({ kind: 'missing' });
  expect(await writeBranchFile(copy, 'out/new.txt', 'x', null)).toMatchObject({ saved: false });
  expect(existsSync(join(base, 'outside', 'new.txt'))).toBe(false);
  symlinkSync(join(base, 'outside', 'secret.txt'), join(copy.path, 'secret.txt'));
  expect(await readBranchFile(copy, 'secret.txt')).toEqual({ kind: 'missing' });
  expect((await listFolder(copy, '')).entries.some(entry => entry.name === 'out' || entry.name === '.git')).toBe(false);
  expect(await listFolder(copy, 'out')).toEqual({ entries: [], truncated: false });
  writeFileSync(join(copy.path, 'bin.dat'), Buffer.from([1, 0, 2]));
  expect(await readBranchFile(copy, 'bin.dat')).toEqual({ kind: 'binary' });
  expect((await workingChanges(copy)).files.length).toBeGreaterThan(0);
});

it('pushes only over https or ssh, and never to an address that could be an option', () => {
  for (const url of ['https://gitlab.example.com/team/app.git', 'ssh://git@host:2222/team/app', 'git@github.com:team/app.git']) expect(pushable(url), url).toBe(true);
  for (const url of ['http://host/app.git', 'file:///tmp/x', 'ext::sh -c touch', '-oProxyCommand=x:y', 'ssh://-oProxy/x', '/Users/me/app.git', 'host::x'])
    expect(pushable(url), url).toBe(false);
  expect(pushTarget(new Map([['remote.origin.url', 'https://u:token@gitlab.example.com/a.git']]))).toEqual({
    url: 'https://u:token@gitlab.example.com/a.git', shown: 'https://gitlab.example.com/a.git' });
  expect(pushTarget(new Map([['remote.origin.url', 'https://x/a.git'], ['remote.origin.pushurl', 'git@x:a.git']]))?.url).toBe('git@x:a.git');
  expect(pushTarget(new Map([['remote.origin.url', 'ext::sh']]))).toBeUndefined();
});

// Many git processes: under the load of the whole suite they take longer than the usual five seconds.
it('knows another repository at the same place by its history and leaves the clone as it was', async () => {
  const person = join(root, 'pay-api');
  await syncClone(home, root, 'pay-api', repository, true);
  const clone = localClone(home, repository);
  const branch = randomUUID();
  await createBranch(home, repository, branch, 'fix/refund', 'main');
  const same = async () => { const read = await personBranches(home, root, 'pay-api', true, repository); return read.ok && read.same; };
  expect(await same()).toBe(true);

  // The same repository from an older copy, gone its own way since: no common tip, the first commit is common.
  cpSync(person, join(base, 'copy'), { recursive: true });
  writeFileSync(join(person, 'src', 'a.txt'), 'two\n');
  git(person, '-c', 'filter.evil.clean=cat', 'commit', '-q', '-am', 'Второй');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await syncClone(home, root, 'pay-api', repository, true)).toMatchObject({ ok: true });
  rmSync(person, { recursive: true });
  cpSync(join(base, 'copy'), person, { recursive: true });
  writeFileSync(join(person, 'src', 'a.txt'), 'three\n');
  git(person, '-c', 'filter.evil.clean=cat', 'commit', '-q', '-am', 'Третий');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await same()).toBe(true);
  expect(await syncClone(home, root, 'pay-api', repository, true)).toMatchObject({ ok: true, bases: ['main'] });

  const before = git(clone, 'for-each-ref');
  const replace = (...init: string[]) => {
    rmSync(person, { recursive: true });
    mkdirSync(person);
    git(person, 'init', '-q', '-b', 'main', ...init);
  };
  // Another one, one with the old history merged in from the side, an empty one, one of another object format.
  replace();
  writeFileSync(join(person, 'other.txt'), 'x\n');
  git(person, 'add', '.');
  git(person, 'commit', '-q', '-m', 'Другой');
  expect(await same()).toBe(false);
  expect(await syncClone(home, root, 'pay-api', repository, true)).toEqual({ ok: false, reason: 'other' });
  // A branch that names the old commit without having it proves nothing.
  writeFileSync(join(person, '.git', 'refs', 'heads', 'named'), git(clone, 'rev-parse', 'refs/remotes/local/main'));
  expect((await syncClone(home, root, 'pay-api', repository, true)).ok).toBe(false);
  expect(await same()).toBe(false);
  rmSync(join(person, '.git', 'refs', 'heads', 'named'));
  git(person, '-c', 'protocol.file.allow=always', 'fetch', '-q', join(base, 'copy'), 'main');
  git(person, 'merge', '-q', '--allow-unrelated-histories', '-m', 'Вобрать', 'FETCH_HEAD');
  expect(await same()).toBe(false);
  replace();
  expect(await syncClone(home, root, 'pay-api', repository, true)).toEqual({ ok: false, reason: 'other' });
  replace('--object-format=sha256');
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Другой');
  expect(await syncClone(home, root, 'pay-api', repository, true)).toEqual({ ok: false, reason: 'other' });
  expect(git(clone, 'for-each-ref')).toBe(before);
  expect(await branchState(home, (await branchCopy(home, repository, branch))!, 'main')).toMatchObject({ changes: 0 });
}, 30_000);
