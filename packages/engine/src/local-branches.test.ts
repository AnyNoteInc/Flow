import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runWorkingCopy, workingChanges, workingDiff } from './changes.js';
import {
  branchCopy, branchOutgoing, branchState, branchWorktree, commitBranch, createBranch, listFolder, localClone, pushBranch, pushDigest, pushTarget, pushable,
  fetchCommand, personBranches, readBranchFile, removeBranch, syncClone, updateBranch, writeBranchFile, type BranchBase, type BranchHome,
} from './local-branches.js';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

let base: string, root: string, home: BranchHome, remote: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
// The test's own git passes over the stranger's filter: only a git of Flow could leave its mark.
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat', ...args], { cwd, env, encoding: 'utf8' });
const repository = randomUUID();
const from = (branch: string, name = 'main', remote: string | null = null): BranchBase => ({ branch, base: name, remote });
const author = { name: 'Виктор', email: 'v@example.invalid' };
/** Syncs the clone for one more branch and makes it, as the core does. */
async function start(name: string, item = from(randomUUID()), others: BranchBase[] = []) {
  expect(await syncClone(home, root, 'pay-api', repository, [...others, item])).toEqual({ ok: true });
  const made = await createBranch(home, repository, item, name);
  if (!made.ok) throw new Error(made.reason);
  return { item, copy: made.copy! };
}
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
  expect(await syncClone(home, root, 'pay-api', repository)).toEqual({ ok: true });
  const seen = await personBranches(home, root, 'pay-api', [], true);
  expect(seen).toMatchObject({ ok: true, bases: ['feature/refund', 'main'], current: 'main', author });
  expect(seen.ok && seen.remote).toMatchObject({ name: 'origin', url: 'file://' + remote });
  expect(await personBranches(home, root, 'pay-api')).toMatchObject({ ok: true, remote: undefined });
  expect(snapshot(join(person, '.git'))).toEqual(before);
  expect(existsSync(join(base, 'ran'))).toBe(false);
  // A new commit of the person's comes with the next sync; a branch they removed goes.
  writeFileSync(join(person, 'src', 'a.txt'), 'two\n');
  git(person, 'commit', '-q', '-am', 'Второй');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await syncClone(home, root, 'pay-api', repository)).toEqual({ ok: true });
  const clone = localClone(home, repository);
  expect(git(clone, 'log', '-1', '--format=%s', 'refs/remotes/local/main').trim()).toBe('Второй');
  expect(git(clone, 'for-each-ref', 'refs/remotes/local').split('\n').filter(Boolean)).toHaveLength(1);
  // Without a new commit no bundle is made at all.
  expect(await syncClone(home, root, 'pay-api', repository)).toEqual({ ok: true });
  expect(existsSync(join(clone, '.git', 'flow-sync.bundle'))).toBe(false);
});

it('makes a branch with its own working copy, saves files without losing a change on disk, commits and pushes', async () => {
  const { item, copy } = await start('fix/refund');
  const { branch } = item;
  expect(copy.path).toBe(branchWorktree(home, branch));
  // The changes panel and the terminal find the copy the way they find a run's.
  expect(await runWorkingCopy(home.flow, 'workspace', branch)).toEqual(copy);
  const twin = from(randomUUID()), lost = from(randomUUID(), 'gone');
  await syncClone(home, root, 'pay-api', repository, [item, twin, lost]);
  expect(await createBranch(home, repository, twin, 'fix/refund')).toEqual({ ok: false, reason: 'exists' });
  expect(await createBranch(home, repository, lost, 'other')).toEqual({ ok: false, reason: 'base' });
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

  expect(await branchState(home, copy, item)).toMatchObject({ ahead: 0, changes: 2 });
  const committed = await commitBranch(home, copy, 'Исправить возврат', author);
  expect(committed.ok).toBe(true);
  expect(await commitBranch(home, copy, 'Пусто', author)).toMatchObject({ ok: false, reason: 'nothing' });
  const state = await branchState(home, copy, item);
  expect(state).toMatchObject({ ahead: 1, changes: 0 });
  expect(git(copy.path, 'log', '-1', '--format=%an <%ae> %s').trim()).toBe('Виктор <v@example.invalid> Исправить возврат');
  const person = await personBranches(home, root, 'pay-api', [item], true);
  if (!person.ok) throw new Error(person.reason);
  const outgoing = await branchOutgoing(home, copy, item, { name: 'fix/refund', head: state.head!, pushed: null }, { git: person.git, remote: 'origin' });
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

it('forgets only the copy of the removed branch, also when its record is damaged', async () => {
  const one = await start('one'), two = await start('two', undefined, [one.item]), three = await start('three', undefined, [one.item, two.item]);
  const clone = localClone(home, repository), left = () => readdirSync(join(clone, '.git', 'worktrees')).sort();
  // An agent can delete the .git file of its own copy: another branch's removal must not drop its record.
  for (const { copy } of [one, two]) rmSync(join(copy.path, '.git'));
  rmSync(join(three.copy.dir, 'gitdir'));
  await removeBranch(home, repository, three.item.branch, 'three', false);
  expect(left()).toEqual([one.item.branch, two.item.branch].sort());
  await removeBranch(home, repository, one.item.branch, 'one', false);
  expect(left()).toEqual([two.item.branch]);
  expect([one, three].map(({ copy }) => existsSync(copy.path) || existsSync(copy.path + '-tmp'))).toEqual([false, false]);
  expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/flow').trim().split('\n'))
    .toEqual(['refs/flow/base/' + two.item.branch, 'refs/heads/two']);
  await start('one', undefined, [two.item]);
});

it.skipIf(process.platform !== 'darwin')('removes a copy without touching the clone or a file outside while a process swaps its folders for links', async () => {
  // `keep` holds the clone, so that a round is not its last branch.
  const { item } = await start('keep');
  const victims = [join(base, 'outside'), join(localClone(home, repository), '.git', 'objects', 'victim')];
  for (const path of victims) {
    mkdirSync(path);
    for (let i = 0; i < 300; i++) writeFileSync(join(path, 'f' + i), 'mine\n');
  }
  const left = () => victims.map(path => readdirSync(path).length), whole = () => left().join() === '300,300';
  for (let round = 0; round < 5 && whole(); round++) {
    const name = 'round-' + round, one = await start(name, undefined, [item]);
    // A full folder and a link to a place with the same names take turns: a delete by path lists the one and deletes through the other.
    const swap = spawn(process.execPath, ['-e', `const fs = require('node:fs'), [dir, ...out] = process.argv.slice(1);
      const move = (from, to) => { try { fs.renameSync(from, to); } catch {} };
      for (let i = 0; i < 20; i++) {
        fs.mkdirSync(dir + '/d' + i);
        for (let k = 0; k < 300; k++) fs.writeFileSync(dir + '/d' + i + '/f' + k, '');
        fs.symlinkSync(out[i % 2], dir + '/l' + i);
      }
      fs.writeFileSync(dir + '/ready', '');
      for (;;) for (let i = 0; i < 20; i++) {
        const [d, l, t] = ['/d', '/l', '/t'].map(name => dir + name + i);
        move(d, t); move(l, d); move(d, l); move(t, d);
      }`, one.copy.path, ...victims], { stdio: 'ignore' });
    const ended = new Promise(done => swap.on('exit', done));
    try {
      await vi.waitFor(() => expect(existsSync(join(one.copy.path, 'ready'))).toBe(true), { timeout: 10_000, interval: 1 });
      // The folder may be refused as not empty; what the removal touches is what counts.
      await removeBranch(home, repository, one.item.branch, name, false).catch(() => undefined);
    } finally { swap.kill('SIGKILL'); await ended; }
    await removeBranch(home, repository, one.item.branch, name, false);
    expect(existsSync(one.copy.path)).toBe(false);
  }
  expect(left()).toEqual([300, 300]);
}, 120_000);

it('reads and writes no file through a link and nothing inside .git', async () => {
  const { copy } = await start('links');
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

it('never commits a repository the agent made inside the copy, and lists it as one that stays out', async () => {
  const { item, copy } = await start('nested');
  // A folder with its own repository whose settings name a program, as an agent could leave it.
  const nested = join(copy.path, 'sub');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  writeFileSync(join(nested, 'x.txt'), 'x\n');
  git(nested, 'add', '.');
  git(nested, 'commit', '-q', '-m', 'x');
  git(nested, 'config', 'core.fsmonitor', `touch ${join(base, 'ran')}`);
  mkdirSync(join(copy.path, 'deep', 'er'), { recursive: true });
  git(join(copy.path, 'deep', 'er'), 'init', '-q');
  git(join(copy.path, 'deep', 'er'), 'commit', '-q', '--allow-empty', '-m', 'y');
  expect((await workingChanges(copy)).files).toEqual([
    { path: 'deep/er', status: 'added', binary: false, nested: true },
    { path: 'sub', status: 'added', binary: false, nested: true },
  ]);
  expect(await branchState(home, copy, item)).toMatchObject({ changes: 0 });
  // Nothing but the nested repositories: there is nothing to commit.
  expect(await commitBranch(home, copy, 'Только вложенный', author)).toMatchObject({ ok: false, reason: 'nothing' });
  writeFileSync(join(copy.path, 'src', 'a.txt'), 'two\n');
  const committed = await commitBranch(home, copy, 'Изменить a', author);
  expect(committed.ok).toBe(true);
  expect(git(copy.path, 'ls-tree', '-r', 'HEAD').split('\n').filter(line => line.startsWith('160000'))).toEqual([]);
  expect(git(copy.path, 'ls-files', '-s').includes('160000')).toBe(false);
  expect(git(copy.path, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('src/a.txt');
  // A plain git status in the copy, as a terminal prompt runs it, does not go into the nested repository.
  git(copy.path, 'status');
  expect(existsSync(join(base, 'ran'))).toBe(false);
});

it('leaves nothing staged when a commit does not happen, so a later git status follows no nested repository', async () => {
  const { copy } = await start('failed');
  // One repository git lists as a folder of its own, one in a new folder that `add` takes for a link.
  for (const place of ['sub', join('deep', 'er')]) {
    const nested = join(copy.path, place);
    mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q');
    git(nested, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(nested, 'config', 'core.fsmonitor', `touch ${join(base, 'ran')}`);
  }
  writeFileSync(join(copy.path, 'src', 'a.txt'), 'two\n');
  // An empty message: git refuses the commit after everything was staged.
  expect(await commitBranch(home, copy, '   ', author)).toMatchObject({ ok: false, reason: 'git' });
  expect(git(copy.path, 'diff', '--cached', '--name-only').trim()).toBe('');
  expect(git(copy.path, 'ls-files', '-s').includes('160000')).toBe(false);
  expect(readFileSync(join(copy.path, 'src', 'a.txt'), 'utf8')).toBe('two\n');
  git(copy.path, 'status');
  expect(existsSync(join(base, 'ran'))).toBe(false);
});

it('pushes only over https or ssh, and never to an address that could be an option', () => {
  for (const url of ['https://gitlab.example.com/team/app.git', 'ssh://git@host:2222/team/app', 'git@github.com:team/app.git']) expect(pushable(url), url).toBe(true);
  for (const url of ['http://host/app.git', 'file:///tmp/x', 'ext::sh -c touch', '-oProxyCommand=x:y', 'ssh://-oProxy/x', '/Users/me/app.git', 'host::x'])
    expect(pushable(url), url).toBe(false);
  expect(pushTarget(new Map([['remote.origin.url', 'https://u:token@gitlab.example.com/a.git']]))).toEqual({ name: 'origin',
    url: 'https://u:token@gitlab.example.com/a.git', shown: 'https://gitlab.example.com/a.git', digest: pushDigest('https://u:token@gitlab.example.com/a.git') });
  // Two addresses that look the same once the sign-in is left out are told apart by their digests.
  const [one, two] = ['https://u:one@gitlab.example.com/a.git', 'https://u:two@gitlab.example.com/a.git']
    .map(url => pushTarget(new Map([['remote.origin.url', url]]))!);
  expect(one!.shown).toBe(two!.shown);
  expect(one!.digest).not.toBe(two!.digest);
  expect(one!.digest).not.toContain('one');
  // A path that looks like a token: only the host is shown, and still each address has its own digest.
  const [first, second] = ['https://gitlab.example.com/glpat-abcdefghijklmnopqrst/x.git', 'https://evil.example.org/glpat-abcdefghijklmnopqrst/x.git']
    .map(url => pushTarget(new Map([['remote.origin.url', url]]))!);
  expect(first!.shown).toBe('https://gitlab.example.com/…');
  expect(second!.shown).toBe('https://evil.example.org/…');
  expect(pushTarget(new Map([['remote.origin.url', 'git@gitlab.example.com:glpat-abcdefghijklmnopqrst/x.git']]))?.shown).toBe('gitlab.example.com:…');
  // An address whose host itself cannot be shown is no target: no card would say where the commit goes.
  expect(pushTarget(new Map([['remote.origin.url', 'https://glpat-abcdefghijklmnopqrst.example.com/x.git']]))).toBeUndefined();
  expect(pushTarget(new Map([['remote.origin.url', 'https://x/a.git'], ['remote.origin.pushurl', 'git@x:a.git']]))?.url).toBe('git@x:a.git');
  expect(pushTarget(new Map([['remote.origin.url', 'ext::sh']]))).toBeUndefined();
});

const commitAll = (path: string, message: string) => { git(path, 'add', '-A'); git(path, 'commit', '-q', '--allow-empty', '-m', message); };

it('knows another repository at the same place by its history and leaves the clone as it was', async () => {
  const person = join(root, 'pay-api');
  const clone = localClone(home, repository);
  const { item, copy } = await start('fix/refund');
  const same = async () => { const read = await personBranches(home, root, 'pay-api', [], true, repository); return read.ok && read.same; };
  expect(await same()).toBe(true);

  // The same repository from an older copy, gone its own way since: no common tip, the first commit is common.
  cpSync(person, join(base, 'copy'), { recursive: true });
  writeFileSync(join(person, 'src', 'a.txt'), 'two\n');
  git(person, '-c', 'filter.evil.clean=cat', 'commit', '-q', '-am', 'Второй');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toMatchObject({ ok: true });
  rmSync(person, { recursive: true });
  cpSync(join(base, 'copy'), person, { recursive: true });
  writeFileSync(join(person, 'src', 'a.txt'), 'three\n');
  git(person, '-c', 'filter.evil.clean=cat', 'commit', '-q', '-am', 'Третий');
  git(person, 'branch', '-D', 'feature/refund');
  expect(await same()).toBe(true);
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });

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
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: false, reason: 'other' });
  // A branch that names the old commit without having it proves nothing.
  writeFileSync(join(person, '.git', 'refs', 'heads', 'named'), git(clone, 'rev-parse', 'refs/remotes/local/main'));
  expect((await syncClone(home, root, 'pay-api', repository, [item])).ok).toBe(false);
  expect(await same()).toBe(false);
  rmSync(join(person, '.git', 'refs', 'heads', 'named'));
  git(person, '-c', 'protocol.file.allow=always', 'fetch', '-q', join(base, 'copy'), 'main');
  git(person, 'merge', '-q', '--allow-unrelated-histories', '-m', 'Вобрать', 'FETCH_HEAD');
  expect(await same()).toBe(false);
  replace();
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: false, reason: 'other' });
  replace('--object-format=sha256');
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Другой');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: false, reason: 'other' });
  expect(git(clone, 'for-each-ref')).toBe(before);
  expect(await branchCopy(home, repository, item.branch)).toMatchObject({ path: copy.path });
  expect(await branchState(home, copy, item)).toMatchObject({ changes: 0 });
});

it('knows a repository by a branch only its remote had, and a shallow clone by where its branches stood', async () => {
  const person = join(root, 'pay-api');
  const same = async () => { const read = await personBranches(home, root, 'pay-api', [], true, repository); return read.ok && read.same; };
  // Pages of the site have a history of their own; the branch of Flow began there.
  git(person, 'checkout', '-q', '--orphan', 'pages');
  commitAll(person, 'Страницы');
  git(person, 'update-ref', 'refs/remotes/origin/pages', 'HEAD');
  git(person, 'checkout', '-q', '-f', 'main');
  git(person, 'branch', '-D', 'pages');
  const { item } = await start('pages', from(randomUUID(), 'pages', 'origin'));
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Дальше');
  expect(await same()).toBe(true);
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });

  const full = join(base, 'full');
  execFileSync('mv', [person, full]);
  git(root, 'clone', '-q', '--depth', '1', 'file://' + full, 'pay-api');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });
  git(full, 'commit', '-q', '--allow-empty', '-m', 'Ещё дальше');
  git(person, 'fetch', '-q', '--depth', '1');
  git(person, 'reset', '-q', '--hard', 'origin/main');
  expect(await same()).toBe(true);
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });
  // A shallow clone of another project is still another one.
  rmSync(person, { recursive: true });
  const other = join(base, 'other');
  mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  for (const name of ['Один', 'Два']) commitAll(other, name);
  git(root, 'clone', '-q', '--depth', '1', 'file://' + other, 'pay-api');
  expect(await same()).toBe(false);
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: false, reason: 'other' });
});

it('keeps the line endings and the byte order mark of a file, and its old text when a save fails half way (S8-12)', async () => {
  const { copy } = await start('text');
  for (const text of ['one\r\ntwo\r\n', '\ufeffclass A {}\r\n', 'a\rb\n', '\ufeff']) {
    writeFileSync(join(copy.path, 'crlf.txt'), text);
    const file = await readBranchFile(copy, 'crlf.txt');
    expect(file).toMatchObject({ kind: 'text', text });
    expect(await writeBranchFile(copy, 'crlf.txt', text + 'x', file.kind === 'text' ? file.version : '')).toMatchObject({ saved: true });
    expect(readFileSync(join(copy.path, 'crlf.txt'), 'utf8')).toBe(text + 'x');
  }
  writeFileSync(join(copy.path, 'long.txt'), 'old text\n'.repeat(4));
  const file = await readBranchFile(copy, 'long.txt');
  const version = file.kind === 'text' ? file.version : '';
  const handle = await open(join(copy.path, 'long.txt'));
  const write = vi.spyOn(Object.getPrototypeOf(handle) as { write: () => Promise<never> }, 'write').mockRejectedValue(new Error('disk full'));
  await handle.close();
  await expect(writeBranchFile(copy, 'long.txt', 'new\n', version)).rejects.toThrow('disk full');
  write.mockRestore();
  expect(readFileSync(join(copy.path, 'long.txt'), 'utf8')).toBe('old text\n'.repeat(4));
  // A shorter text leaves nothing of the longer one.
  expect(await writeBranchFile(copy, 'long.txt', 'new\n', version)).toMatchObject({ saved: true });
  expect(readFileSync(join(copy.path, 'long.txt'), 'utf8')).toBe('new\n');
});

it('offers and copies branches with the names people use, also under the name they have', async () => {
  const person = join(root, 'pay-api');
  const names = ['feature/#12-fix', 'fix/token-refresh', 'правка'];
  for (const name of names) git(person, 'branch', name);
  git(person, 'checkout', '-q', 'правка');
  expect(await personBranches(home, root, 'pay-api')).toMatchObject({ ok: true, bases: ['feature/#12-fix', 'feature/refund', 'fix/token-refresh', 'main', 'правка'], current: 'правка' });
  const items = names.map(name => from(randomUUID(), name));
  for (const [index, name] of names.entries()) {
    const { copy, item } = await start(name, items[index], items.slice(0, index));
    expect(git(copy.path, 'symbolic-ref', '--short', 'HEAD').trim()).toBe(name);
    expect(await branchState(home, copy, item)).toEqual({ head: git(person, 'rev-parse', name).trim(), ahead: 0, outdated: false, changes: 0 });
  }
  // Git keeps a branch as a file: `fix` has no place beside `fix/token-refresh`.
  const short = from(randomUUID());
  await syncClone(home, root, 'pay-api', repository, [...items, short]);
  expect(await createBranch(home, repository, short, 'fix')).toEqual({ ok: false, reason: 'overlap' });
  // Names that the disk may take for one, or for a folder and a file, do not stop the sync of the others.
  const head = git(person, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(person, '.git', 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${head} refs/heads/Fix\n${head} refs/heads/MAIN\n`);
  expect(await syncClone(home, root, 'pay-api', repository, items)).toEqual({ ok: true });
});

it('copies a branch only a remote has, and keeps a copy whose base is gone', async () => {
  const person = join(root, 'pay-api');
  git(person, 'checkout', '-q', '-b', 'theirs');
  writeFileSync(join(person, 'src', 'b.txt'), 'theirs\n');
  commitAll(person, 'Чужой');
  git(person, 'update-ref', 'refs/remotes/origin/team/theirs', 'HEAD');
  git(person, 'checkout', '-q', 'main');
  git(person, 'branch', '-D', 'theirs');
  const { item, copy } = await start('team/theirs', from(randomUUID(), 'team/theirs', 'origin'));
  expect(readFileSync(join(copy.path, 'src', 'b.txt'), 'utf8')).toBe('theirs\n');
  writeFileSync(join(copy.path, 'mine.txt'), 'mine\n');
  expect(await commitBranch(home, copy, 'Мой', author)).toMatchObject({ ok: true });
  // The person removes the branch: the copy still knows where it began.
  git(person, 'update-ref', '-d', 'refs/remotes/origin/team/theirs');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });
  const seen = await personBranches(home, root, 'pay-api', [item]);
  expect(seen.ok && seen.tips.get(item.branch)).toBeUndefined();
  expect(await branchState(home, copy, item)).toMatchObject({ ahead: 1, outdated: false });
  expect(await updateBranch(home, copy, item, 'team/theirs', author)).toEqual({ ok: true, updated: 0 });
});

it('reads a branch made before the base was remembered', async () => {
  const { item, copy } = await start('old');
  const clone = localClone(home, repository);
  const forget = () => git(clone, 'update-ref', '-d', 'refs/flow/base/' + item.branch);
  forget();
  writeFileSync(join(copy.path, 'mine.txt'), 'mine\n');
  await commitBranch(home, copy, 'Мой', author);
  expect(await branchState(home, copy, item)).toMatchObject({ ahead: 1, outdated: false });
  // The next sync remembers it, also when the person renamed the base meanwhile.
  git(join(root, 'pay-api'), 'branch', '-m', 'main', 'trunk');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });
  expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes/local', 'refs/flow/base').trim().split('\n')).toEqual([
    'refs/flow/base/' + item.branch, 'refs/remotes/local/feature/refund', 'refs/remotes/local/trunk']);
  forget();
  // Nothing but the copy's own record is left.
  expect(await branchState(home, copy, item)).toMatchObject({ ahead: 1, outdated: false });
});

it('works in a repository with SHA-256 names: changes, diffs, commits and what a push carries', async () => {
  const path = join(root, 'pay-api');
  rmSync(path, { recursive: true });
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main', '--object-format=sha256');
  writeFileSync(join(path, 'a.txt'), 'one\n');
  commitAll(path, 'Начало');
  const { item, copy } = await start('fix');
  writeFileSync(join(copy.path, 'a.txt'), 'two\n');
  writeFileSync(join(copy.path, 'b.txt'), 'new\n');
  expect(await branchState(home, copy, item)).toMatchObject({ changes: 2, ahead: 0 });
  expect((await workingChanges(copy)).files.map(file => file.path)).toEqual(['a.txt', 'b.txt']);
  const fresh = await workingDiff(copy, 'b.txt');
  git(copy.path, 'add', '-N', 'b.txt');
  expect(fresh).toEqual({ kind: 'text', text: git(copy.path, 'diff', 'HEAD', '--', 'b.txt').replace(/^index 0+\.\.([0-9a-f]+)/m, 'index 0000000..$1') });
  const made = await commitBranch(home, copy, 'Два', author);
  expect(made).toMatchObject({ ok: true, head: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
  const person = await personBranches(home, root, 'pay-api', [item]);
  expect(await branchOutgoing(home, copy, item, { name: 'fix', head: made.ok ? made.head! : '', pushed: null }, { git: person.ok ? person.git : undefined as never, remote: 'origin' }))
    .toMatchObject({ commits: [{ subject: 'Два' }], total: { commits: 1, files: 2 }, server: 'new' });
});

it('says what else a push carries and what the server has under the name (bug 15)', async () => {
  const person = join(root, 'pay-api');
  const server = () => git(person, 'push', '-q', 'origin', 'main', 'main:release');
  server();
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Не отправлен 1');
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Не отправлен 2');
  const { item, copy } = await start('main');
  writeFileSync(join(copy.path, 'mine.txt'), 'mine\n');
  const made = await commitBranch(home, copy, 'Мой', author);
  const head = made.ok ? made.head! : '';
  const ask = async (name: string, pushed: string | null = null, at = head) => {
    const seen = await personBranches(home, root, 'pay-api', [item], true);
    if (!seen.ok) throw new Error(seen.reason);
    const { hidden, server, commits } = await branchOutgoing(home, copy, item, { name, head: at, pushed }, { git: seen.git, remote: 'origin' });
    return { hidden, server, commits: commits.map(commit => commit.subject) };
  };
  expect(await ask('main')).toEqual({ hidden: 2, server: 'update', commits: ['Мой'] });
  expect(await ask('other')).toEqual({ hidden: 2, server: 'new', commits: ['Мой'] });
  // Flow sent it: the commits of the base went along, and a second push carries only what came after.
  expect(await ask('main', head)).toMatchObject({ hidden: 0, server: 'same' });
  writeFileSync(join(copy.path, 'mine.txt'), 'again\n');
  const next = await commitBranch(home, copy, 'Ещё', author);
  expect(await ask('main', head, next.ok ? next.head! : '')).toMatchObject({ hidden: 0, server: 'update' });
  // Somebody else moved the branch on the server, as the person's last fetch tells: git will refuse the push.
  git(person, 'checkout', '-q', '-b', 'side', 'origin/main');
  git(person, 'commit', '-q', '--allow-empty', '-m', 'Чужой');
  git(person, 'push', '-q', 'origin', 'side:main');
  expect(await ask('main')).toMatchObject({ server: 'diverged' });
  expect(await ask('main', head)).toMatchObject({ server: 'diverged' });
  // The person rewrote the base and dropped the old commits: nobody can count them any more.
  git(person, 'branch', '-D', 'main');
  git(person, 'reflog', 'expire', '--expire=now', '--all');
  git(person, 'gc', '-q', '--prune=now');
  expect(await ask('main')).toMatchObject({ hidden: null });
});

it('brings later commits of the base into a copy, by a move or a merge, and never over the person\'s work (bug 16)', async () => {
  const person = join(root, 'pay-api');
  const { item, copy } = await start('fix/refund');
  const write = (text: string, message: string, file = join('src', 'a.txt')) => { writeFileSync(join(person, file), text); commitAll(person, message); };
  const tip = async () => { const seen = await personBranches(home, root, 'pay-api', [item]); return seen.ok ? seen.tips.get(item.branch) : undefined; };
  const sync = () => syncClone(home, root, 'pay-api', repository, [item]);
  write('two\n', 'Второй');
  // The copy says so before anything is copied.
  expect(await branchState(home, copy, item, await tip())).toMatchObject({ ahead: 0, outdated: true });
  await sync();
  expect(await updateBranch(home, copy, item, 'fix/refund', null)).toEqual({ ok: true, updated: 1 });
  expect(readFileSync(join(copy.path, 'src', 'a.txt'), 'utf8')).toBe('two\n');
  expect(await branchState(home, copy, item, await tip())).toMatchObject({ ahead: 0, outdated: false, changes: 0 });

  // Work that is not committed stays, and nothing comes over it.
  write('three\n', 'Третий');
  await sync();
  writeFileSync(join(copy.path, 'Refund.java'), 'class Refund { long amount; }\n');
  expect(await updateBranch(home, copy, item, 'fix/refund', author)).toEqual({ ok: false, reason: 'changes' });
  expect((await commitBranch(home, copy, 'Мой', author)).ok).toBe(true);
  expect(await updateBranch(home, copy, item, 'fix/refund', null)).toEqual({ ok: false, reason: 'author' });
  expect(await updateBranch(home, copy, item, 'fix/refund', author)).toEqual({ ok: true, updated: 1 });
  expect(git(copy.path, 'log', '-1', '--format=%an %s').trim()).toBe("Виктор Merge branch 'main' into fix/refund");
  expect(readFileSync(join(copy.path, 'src', 'a.txt'), 'utf8')).toBe('three\n');

  // Both changed one line: the copy stays as it was, without a half-made merge.
  write('theirs\n', 'Четвёртый');
  await sync();
  writeFileSync(join(copy.path, 'src', 'a.txt'), 'mine\n');
  await commitBranch(home, copy, 'Мой два', author);
  expect(await updateBranch(home, copy, item, 'fix/refund', author)).toEqual({ ok: false, reason: 'conflict' });
  expect(git(copy.path, 'status', '--porcelain')).toBe('');
  expect(readFileSync(join(copy.path, 'src', 'a.txt'), 'utf8')).toBe('mine\n');
  expect(existsSync(join(base, 'ran'))).toBe(false);
});

it('does not bring a file over one git is told to ignore', async () => {
  const person = join(root, 'pay-api');
  writeFileSync(join(person, '.gitignore'), '.env\nlocal\n');
  commitAll(person, 'Не хранить .env');
  const { item, copy } = await start('fix');
  writeFileSync(join(copy.path, '.env'), 'mine\n');
  git(person, 'add', '-f', '.gitignore');
  writeFileSync(join(person, '.env'), 'theirs\n');
  git(person, 'add', '-f', '.env');
  commitAll(person, 'Положить .env');
  await syncClone(home, root, 'pay-api', repository, [item]);
  expect(await updateBranch(home, copy, item, 'fix', author)).toEqual({ ok: false, reason: 'changes' });
  expect(readFileSync(join(copy.path, '.env'), 'utf8')).toBe('mine\n');
  // The same for a file in the place of a folder that comes.
  rmSync(join(copy.path, '.env'));
  writeFileSync(join(copy.path, 'local'), 'mine\n');
  mkdirSync(join(person, 'local'));
  writeFileSync(join(person, 'local', 'x.txt'), 'x\n');
  git(person, 'add', '-f', 'local');
  commitAll(person, 'Папка local');
  await syncClone(home, root, 'pay-api', repository, [item]);
  expect(await updateBranch(home, copy, item, 'fix', author)).toEqual({ ok: false, reason: 'changes' });
  expect(readFileSync(join(copy.path, 'local'), 'utf8')).toBe('mine\n');
});

it('copies a shallow clone, and says that a partial one cannot be copied', async () => {
  const person = join(root, 'pay-api');
  for (const name of ['Второй', 'Третий']) git(person, 'commit', '-q', '--allow-empty', '-m', name);
  const full = join(base, 'full');
  execFileSync('mv', [person, full]);
  git(root, 'clone', '-q', '--depth', '1', 'file://' + full, 'pay-api');
  const { item, copy } = await start('fix');
  expect(git(copy.path, 'log', '--format=%s').trim()).toBe('Третий');
  git(full, 'commit', '-q', '--allow-empty', '-m', 'Четвёртый');
  git(person, 'fetch', '-q', '--depth', '1');
  git(person, 'reset', '-q', '--hard', 'origin/main');
  expect(await syncClone(home, root, 'pay-api', repository, [item])).toEqual({ ok: true });
  const seen = await personBranches(home, root, 'pay-api', [item]);
  expect(await branchState(home, copy, item, seen.ok ? seen.tips.get(item.branch) : undefined)).toMatchObject({ outdated: true });

  rmSync(person, { recursive: true });
  git(full, 'config', 'uploadpack.allowFilter', 'true');
  git(root, 'clone', '-q', '--filter=blob:none', '--no-checkout', 'file://' + full, 'pay-api');
  expect(await syncClone(home, root, 'pay-api', randomUUID(), [from(randomUUID())])).toEqual({ ok: false, reason: 'partial' });
});

it('names a command that takes the branch into the person\'s own repository', async () => {
  const person = join(root, 'pay-api');
  rmSync(join(person, '.git', 'info', 'attributes'));
  const { item, copy } = await start('правка/#7');
  writeFileSync(join(copy.path, 'mine.txt'), 'mine\n');
  const made = await commitBranch(home, copy, 'Мой', author);
  const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { cwd: base, env, stdio: 'pipe' });
  run(fetchCommand(home, repository, 'правка/#7', person, false));
  expect(git(person, 'rev-parse', 'refs/heads/правка/#7').trim()).toBe(made.ok ? made.head : '');
  expect(git(person, 'status', '--porcelain')).toBe('');
  // The person is on that branch: git fetches into no branch that is checked out, a pull moves it on.
  git(person, 'checkout', '-q', 'правка/#7');
  writeFileSync(join(copy.path, 'mine.txt'), 'again\n');
  const next = await commitBranch(home, copy, 'Ещё', author);
  run(fetchCommand(home, repository, 'правка/#7', person, true));
  expect(git(person, 'rev-parse', 'HEAD').trim()).toBe(next.ok ? next.head : '');
  expect(item.base).toBe('main');
  expect(fetchCommand(home, repository, 'heads/x', "/Users/x/it's here", false)).toMatch(/^git -C '\/Users\/x\/it'\\''s here' fetch \S+ refs\/heads\/heads\/x:refs\/heads\/heads\/x$/);
});
