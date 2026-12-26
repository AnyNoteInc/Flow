import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findGit, folderIdentity, gitSandbox, localRepository as seen, nodeId, personRepository, repositoryLanguages, shownRemote, walkFolder } from './local-repos.js';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

let base: string, root: string, quiet: string, outside: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Тест', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Тест', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
const localRepository = async (folder: string, place: string, home: string, shown: string, flow?: string) => seen(await personRepository(folder, place, home, flow), shown);
function repository(path: string, files: Record<string, string> = { 'README.md': '# x\n' }) {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'Первый коммит');
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-local-')));
  root = join(base, 'code');
  quiet = join(base, 'git-home');
  outside = join(base, 'outside');
  mkdirSync(quiet);
  mkdirSync(root);
  repository(outside);
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

it('shows the way to each repository, also nested ones, and enters no link, node_modules or hidden folder', async () => {
  repository(join(root, 'team', 'pay-api'), { 'src/Refund.java': 'class Refund {}\n' });
  repository(join(root, 'team', 'pay-api', 'libs', 'money'));
  repository(join(root, 'node_modules', 'left-pad'));
  repository(join(root, 'web', 'node_modules', 'react'));
  repository(join(root, '.cache', 'hidden'));
  mkdirSync(join(root, 'empty', 'deeper'), { recursive: true });
  symlinkSync(outside, join(root, 'link-out'));
  symlinkSync(root, join(root, 'team', 'loop'));
  const identity = (await folderIdentity(root))!;
  const walk = await walkFolder(root, identity.device);
  const byName = Object.fromEntries(walk.nodes.map(node => [node.name, node]));
  expect(walk.nodes.map(node => node.name).sort()).toEqual(['code', 'money', 'libs', 'pay-api', 'team'].sort());
  expect(byName['code']!.parent).toBeNull();
  expect(byName['pay-api']).toMatchObject({ kind: 'repository', parent: byName['team']!.id });
  expect(byName['money']).toMatchObject({ kind: 'repository', parent: byName['libs']!.id });
  expect(byName['libs']!.kind).toBe('folder');
  expect(walk).toMatchObject({ repositories: 2, truncated: false, skipped: { links: 2, modules: 2, devices: 0 } });
  expect(walk.places.get(nodeId('team/pay-api'))).toBe('team/pay-api');
  // The same folder walked again names its nodes the same way.
  expect((await walkFolder(root, identity.device)).nodes.map(node => node.id)).toEqual(walk.nodes.map(node => node.id));
  // A folder of Flow inside it is not walked.
  expect((await walkFolder(root, identity.device, [join(root, 'team')])).repositories).toBe(0);
});

it('tells a folder from a link or another folder put in its place', async () => {
  const before = await folderIdentity(root);
  expect(before?.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(await folderIdentity(join(base, 'missing'))).toBeUndefined();
  symlinkSync(root, join(base, 'alias'));
  expect(await folderIdentity(join(base, 'alias'))).toBeUndefined();
  rmSync(root, { recursive: true });
  mkdirSync(root);
  expect((await folderIdentity(root))?.digest).not.toBe(before?.digest);
});

it('reads the branch, last commit, changes, remote and languages as git does', async () => {
  const path = join(root, 'pay-api');
  repository(path, { 'src/Refund.java': 'class Refund {}\n', 'src/Pay.java': 'class Pay {}\n', 'web/app.ts': 'export {}\n',
    'node_modules/x/index.js': '1\n', 'Old notes.md': 'удалить\n' });
  git(path, 'remote', 'add', 'origin', 'https://robot:glpat-abcdefghijklmnopqrst@gitlab.example.com/pay/pay-api.git');
  git(path, 'checkout', '-q', '-b', 'feature/refund');
  writeFileSync(join(path, 'src/Refund.java'), 'class Refund { int amount; }\n');
  rmSync(join(path, 'Old notes.md'));
  writeFileSync(join(path, 'Новый.java'), 'class New {}\n');
  const info = await localRepository(root, 'pay-api', quiet, '~/code/pay-api');
  expect(info.state).toBe('ready');
  if (info.state !== 'ready') return;
  expect(info.branch).toBe('feature/refund');
  expect(info.head).toMatchObject({ id: git(path, 'rev-parse', 'HEAD').trim(), subject: 'Первый коммит', author: 'Тест' });
  expect(info.changes.files.map(file => [file.path, file.status]).sort()).toEqual([
    ['Old notes.md', 'deleted'], ['src/Refund.java', 'modified'], ['Новый.java', 'added']]);
  expect(info.remote).toBe('https://gitlab.example.com/pay/pay-api.git');
  expect(info.languages[0]).toEqual({ name: 'Java', share: 0.667 });
  expect(info.languages.map(item => item.name)).toEqual(['Java', 'TypeScript']);
  // Detached HEAD and a repository without a commit.
  git(path, 'checkout', '-q', '--detach');
  expect(await localRepository(root, 'pay-api', quiet, '~/code/pay-api')).toMatchObject({ branch: null });
  mkdirSync(join(root, 'fresh'));
  git(join(root, 'fresh'), 'init', '-q', '-b', 'main');
  expect(await localRepository(root, 'fresh', quiet, '~/code/fresh')).toMatchObject({ state: 'ready', branch: 'main', head: null, remote: null });
});

it('names the followed branch, each new file of a new folder and a repository inside, whatever a commit says of itself', async () => {
  const path = join(root, 'app');
  repository(path);
  // A tag of the same name does not change how the branch is called.
  git(path, 'tag', 'main');
  expect(await localRepository(root, 'app', quiet, '~/app')).toMatchObject({ branch: 'main', upstream: null });
  git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(path, 'config', 'remote.origin.url', 'https://gitlab.example.com/a.git');
  git(path, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(path, 'config', 'branch.main.remote', 'origin');
  git(path, 'config', 'branch.main.merge', 'refs/heads/main');
  expect(await localRepository(root, 'app', quiet, '~/app')).toMatchObject({ upstream: { name: 'origin/main', gone: false, track: { ahead: 0, behind: 0 } } });
  // A commit made outside the calendar, with a name and a subject that would turn the line around.
  execFileSync('git', ['-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'Один\u202eдва\tтри 👩\u200d💻'], { cwd: path,
    env: { ...env, GIT_AUTHOR_NAME: 'Имя\u200b\u0007', GIT_COMMITTER_DATE: '@999999999999 +0545' } });
  mkdirSync(join(path, 'new', 'deep'), { recursive: true });
  writeFileSync(join(path, 'new', 'deep', 'a.txt'), 'a\n');
  writeFileSync(join(path, 'new', 'b.txt'), 'b\n');
  repository(join(path, 'new', 'inner'));
  const info = await localRepository(root, 'app', quiet, '~/app');
  expect(info).toMatchObject({ state: 'ready', upstream: { track: { ahead: 1, behind: 0 } }, head: { subject: 'Один два три 👩\u200d💻', author: 'Имя' } });
  expect(info.state === 'ready' && info.changes).toEqual({ truncated: false, files: [
    { path: 'new/b.txt', status: 'added', binary: false }, { path: 'new/deep/a.txt', status: 'added', binary: false },
    { path: 'new/inner', status: 'added', binary: false, nested: true }] });
  git(path, 'update-ref', '-d', 'refs/remotes/origin/main');
  expect(await localRepository(root, 'app', quiet, '~/app')).toMatchObject({ upstream: { name: 'origin/main', gone: true, track: null } });
});

it('reads a repository with linked hooks and the socket of git\'s own file monitor, and no other link or pipe (S8-12)', async () => {
  const path = join(root, 'hooked');
  repository(path);
  const at = (...parts: string[]) => join(path, '.git', ...parts);
  // A shared hooks folder, as teams link it; a pipe stands in for the socket the monitor leaves.
  mkdirSync(join(path, '.githooks'));
  rmSync(at('hooks'), { recursive: true, force: true });
  symlinkSync(join(path, '.githooks'), at('hooks'));
  execFileSync('mkfifo', [at('fsmonitor--daemon.ipc')]);
  git(path, 'worktree', 'add', '-q', join(root, 'hooked-tree'), '-b', 'tree');
  execFileSync('mkfifo', [at('worktrees', 'hooked-tree', 'fsmonitor--daemon.ipc')]);
  for (const place of ['hooked', 'hooked-tree']) expect(await localRepository(root, place, quiet, '~/' + place), place).toMatchObject({ state: 'ready' });
  // One linked hook among plain ones.
  rmSync(at('hooks'));
  mkdirSync(at('hooks'));
  symlinkSync('/usr/bin/true', at('hooks', 'pre-commit'));
  expect(await localRepository(root, 'hooked', quiet, '~/hooked')).toMatchObject({ state: 'ready' });
  // The same names among refs are data git reads.
  symlinkSync(join(outside, '.git', 'refs', 'heads'), at('refs', 'heads', 'hooks'));
  expect(await localRepository(root, 'hooked', quiet, '~/hooked')).toMatchObject({ state: 'unavailable', reason: 'foreign' });
  rmSync(at('refs', 'heads', 'hooks'));
  execFileSync('mkfifo', [at('other.ipc')]);
  expect(await localRepository(root, 'hooked', quiet, '~/hooked')).toMatchObject({ state: 'unavailable', reason: 'foreign' });
});

it('runs no program the repository names: filters, fsmonitor, signatures, hooks or a pager', async () => {
  const path = join(root, 'evil');
  repository(path, { 'a.txt': 'one\n', 'b.secret': 'two\n', 'c.empty': 'ten\n' });
  const marker = join(base, 'ran');
  const program = `touch ${marker}`;
  // An included file inside the picked folder is read; one outside it is refused below.
  writeFileSync(join(root, 'included'), `[filter "hidden"]\n\tclean = ${program}\n\tprocess = ${program}\n`);
  git(path, 'config', 'filter.evil.clean', program);
  git(path, 'config', 'filter.evil.smudge', program);
  git(path, 'config', 'include.path', join(root, 'included'));
  // A filter may have no name at all.
  git(path, 'config', 'filter..clean', program);
  git(path, 'config', 'core.fsmonitor', program);
  git(path, 'config', 'core.pager', program);
  git(path, 'config', 'log.showSignature', 'true');
  git(path, 'config', 'gpg.program', program);
  git(path, 'config', 'core.hooksPath', join(base, 'hooks'));
  mkdirSync(join(base, 'hooks'));
  writeFileSync(join(base, 'hooks', 'post-index-change'), `#!/bin/sh\n${program}\n`, { mode: 0o755 });
  // .git/info/attributes is not covered by --attr-source.
  writeFileSync(join(path, '.git', 'info', 'attributes'), '* filter=evil\n*.secret filter=hidden\n*.empty filter=\n');
  writeFileSync(join(path, '.gitattributes'), '* filter=evil\n');
  // A file changed within the same second as the index looks racy: git would read it through its clean filter.
  // Same length, same second: only the content tells, and git reads it through the clean filter of its attributes.
  writeFileSync(join(path, 'a.txt'), 'six\n');
  writeFileSync(join(path, 'b.secret'), 'one\n');
  writeFileSync(join(path, 'c.empty'), 'two\n');
  const info = await localRepository(root, 'evil', quiet, '~/code/evil');
  expect(info.state).toBe('ready');
  expect(existsSync(marker)).toBe(false);
  // The same repository read by plain git does run the filter: the test above would see it.
  try {
    execFileSync('git', ['--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'status', '--porcelain'], { cwd: path, env, stdio: 'ignore' });
  } catch { /* The marker is enough: a filter of the "process" kind ran and spoke no protocol. */ }
  expect(existsSync(marker)).toBe(true);
});

it('reads a worktree or submodule only when its Git data is inside the picked folder', async () => {
  const main = join(root, 'main');
  repository(main);
  git(main, 'worktree', 'add', '-q', join(root, 'feature'), '-b', 'feature');
  expect(await localRepository(root, 'feature', quiet, '~/code/feature')).toMatchObject({ state: 'ready', branch: 'feature' });
  git(outside, 'worktree', 'add', '-q', join(root, 'theirs'), '-b', 'theirs');
  expect(await localRepository(root, 'theirs', quiet, '~/code/theirs')).toMatchObject({ state: 'unavailable', reason: 'foreign' });
  // A link on the way, or a .git that is a link, is not followed.
  symlinkSync(main, join(root, 'alias'));
  expect(await localRepository(root, 'alias', quiet, '~/code/alias')).toMatchObject({ state: 'unavailable', reason: 'missing' });
  mkdirSync(join(root, 'linked'));
  symlinkSync(join(outside, '.git'), join(root, 'linked', '.git'));
  expect(await localRepository(root, 'linked', quiet, '~/code/linked')).toMatchObject({ state: 'unavailable', reason: 'missing' });
  expect(await localRepository(root, '../outside', quiet, '~/outside')).toMatchObject({ state: 'unavailable', reason: 'missing' });
  expect(statSync(quiet).isDirectory()).toBe(true);
});

it('reads no Git data from outside the picked folder or from Flow\'s own', async () => {
  const flow = join(root, 'flow-home');
  repository(join(flow, 'workspace', 'repos', 'clone'));
  const refused = async (place: string) =>
    expect(await localRepository(root, place, quiet, '~/' + place, flow), place).toMatchObject({ state: 'unavailable', reason: 'foreign' });
  // A .git folder whose commondir names another repository.
  repository(join(root, 'common'));
  writeFileSync(join(root, 'common', '.git', 'commondir'), join(outside, '.git') + '\n');
  await refused('common');
  // Objects borrowed from elsewhere.
  repository(join(root, 'borrowed'));
  writeFileSync(join(root, 'borrowed', '.git', 'objects', 'info', 'alternates'), join(outside, '.git', 'objects') + '\n');
  await refused('borrowed');
  // Git's own files or folders as links.
  repository(join(root, 'linked-config'));
  rmSync(join(root, 'linked-config', '.git', 'config'));
  symlinkSync(join(outside, '.git', 'config'), join(root, 'linked-config', '.git', 'config'));
  await refused('linked-config');
  repository(join(root, 'linked-refs'));
  rmSync(join(root, 'linked-refs', '.git', 'refs'), { recursive: true });
  symlinkSync(join(outside, '.git', 'refs'), join(root, 'linked-refs', '.git', 'refs'));
  await refused('linked-refs');
  // Links deeper in: a pack folder, a loose object folder, a refs folder, a shared index.
  repository(join(root, 'linked-pack'));
  git(outside, 'gc', '-q');
  rmSync(join(root, 'linked-pack', '.git', 'objects', 'pack'), { recursive: true });
  symlinkSync(join(outside, '.git', 'objects', 'pack'), join(root, 'linked-pack', '.git', 'objects', 'pack'));
  await refused('linked-pack');
  repository(join(root, 'linked-loose'));
  const [loose] = readdirSync(join(root, 'linked-loose', '.git', 'objects')).filter(name => /^[0-9a-f]{2}$/.test(name));
  rmSync(join(root, 'linked-loose', '.git', 'objects', loose!), { recursive: true });
  symlinkSync(join(outside, '.git', 'objects'), join(root, 'linked-loose', '.git', 'objects', loose!));
  await refused('linked-loose');
  repository(join(root, 'linked-heads'));
  rmSync(join(root, 'linked-heads', '.git', 'refs', 'heads'), { recursive: true });
  symlinkSync(join(outside, '.git', 'refs', 'heads'), join(root, 'linked-heads', '.git', 'refs', 'heads'));
  await refused('linked-heads');
  repository(join(root, 'shared-index'));
  symlinkSync(join(outside, '.git', 'index'), join(root, 'shared-index', '.git', 'sharedindex.' + 'a'.repeat(40)));
  await refused('shared-index');
  // A worktree whose commondir ends with a space: git reads the folder with the space, not the one it seems to name.
  repository(join(root, 'main-wt'));
  git(join(root, 'main-wt'), 'worktree', 'add', '-q', join(root, 'spaced'), '-b', 'spaced');
  const spaced = join(root, 'main-wt', '.git', 'worktrees', 'spaced', 'commondir');
  mkdirSync(join(root, 'decoy', '.git'), { recursive: true });
  mkdirSync(join(root, 'decoy', '.git ', 'objects'), { recursive: true });
  writeFileSync(spaced, '../../../../decoy/.git \n');
  await refused('spaced');
  writeFileSync(spaced, '../..\n');
  expect(await localRepository(root, 'spaced', quiet, '~/code/spaced', flow)).toMatchObject({ state: 'ready', branch: 'spaced' });
  writeFileSync(join(root, 'spaced', '.git'), `gitdir: ${join(root, 'main-wt', '.git', 'worktrees', 'spaced')} \n`);
  await refused('spaced');
  // Settings included from a file outside.
  repository(join(root, 'included'));
  writeFileSync(join(base, 'settings'), '[remote "origin"]\n\turl = https://elsewhere.example/x.git\n');
  git(join(root, 'included'), 'config', 'include.path', join(base, 'settings'));
  // On macOS the sandbox does not let git read the file at all; elsewhere its origin is refused.
  expect(await localRepository(root, 'included', quiet, '~/code/included', flow)).toMatchObject({ state: 'unavailable' });
  // A worktree file that names a clone of Flow's, inside the picked folder.
  mkdirSync(join(root, 'into-flow'));
  writeFileSync(join(root, 'into-flow', '.git'), `gitdir: ${join(flow, 'workspace', 'repos', 'clone', '.git')}\n`);
  await refused('into-flow');
  expect(await localRepository(root, join('flow-home', 'workspace', 'repos', 'clone'), quiet, '~/x', flow)).toMatchObject({ state: 'unavailable' });
  // The same repositories without the traps are read.
  expect(await localRepository(root, 'common', quiet, '~/code/common', flow).then(() => localRepository(outside, '', quiet, '~/outside')))
    .toMatchObject({ state: 'ready' });
});

it('takes ref tables only by their plain names', async () => {
  const path = join(root, 'tables');
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main', '--ref-format=reftable');
  writeFileSync(join(path, 'a.txt'), 'a\n');
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'Таблицы');
  expect(await localRepository(root, 'tables', quiet, '~/code/tables')).toMatchObject({ state: 'ready', branch: 'main' });
  const list = join(path, '.git', 'reftable', 'tables.list');
  writeFileSync(list, '../../../../outside/.git/reftable/0x000000000001-0x000000000002-00000000.ref\n');
  expect(await localRepository(root, 'tables', quiet, '~/code/tables')).toMatchObject({ state: 'unavailable', reason: 'foreign' });
});

it.skipIf(process.platform !== 'darwin')('runs git in a sandbox that reads only the picked folder and starts no program', async () => {
  const program = await findGit();
  expect(program).toBeTruthy();
  const path = join(root, 'jailed');
  repository(path, { 'a.txt': 'one\n' });
  const profile = gitSandbox(program!, root, quiet, join(root, 'flow-home'));
  const jailed = (...args: string[]) => {
    try {
      return execFileSync('/usr/bin/sandbox-exec', ['-p', profile, program!, ...args], { cwd: path, env: { ...env, HOME: quiet, GIT_DIR: join(path, '.git'), GIT_WORK_TREE: path }, encoding: 'utf8', stdio: 'pipe' });
    } catch { return 'failed'; }
  };
  expect(jailed('log', '-1', '--format=%s')).toBe('Первый коммит\n');
  // Objects of a repository outside cannot be read, even when the repository names them.
  writeFileSync(join(path, '.git', 'objects', 'info', 'alternates'), join(outside, '.git', 'objects') + '\n');
  expect(jailed('cat-file', '-p', git(outside, 'rev-parse', 'HEAD').trim())).toBe('failed');
  // Nor a program it names.
  const marker = join(root, 'ran');
  writeFileSync(join(path, '.git', 'info', 'attributes'), '* filter=x\n');
  writeFileSync(join(path, 'a.txt'), 'six\n');
  jailed('-c', `filter.x.clean=touch ${marker}; cat`, 'status', '--porcelain');
  expect(existsSync(marker)).toBe(false);
  // Outside the sandbox the same call runs it: the check above would see it.
  execFileSync(program!, ['-c', `filter.x.clean=touch ${marker}; cat`, 'status', '--porcelain'], { cwd: path, env, stdio: 'ignore' });
  expect(existsSync(marker)).toBe(true);
});

it('reads a repository with SHA-256 object names', async () => {
  const path = join(root, 'modern');
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main', '--object-format=sha256');
  writeFileSync(join(path, 'a.go'), 'package a\n');
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'Новый формат');
  writeFileSync(join(path, 'b.go'), 'package a\n');
  const info = await localRepository(root, 'modern', quiet, '~/code/modern');
  expect(info).toMatchObject({ state: 'ready', branch: 'main', head: { subject: 'Новый формат' },
    changes: { files: [{ path: 'b.go', status: 'added' }], truncated: false } });
  expect(info.state === 'ready' && info.head?.id).toMatch(/^[0-9a-f]{64}$/);
});

it('shows a remote without a user name, password or token', () => {
  expect(shownRemote('https://user:secret@gitlab.example.com/a/b.git?x=1#y')).toBe('https://gitlab.example.com/a/b.git');
  expect(shownRemote('git@github.com:team/app.git')).toBe('github.com:team/app.git');
  expect(shownRemote('ssh://git@host:2222/team/app')).toBe('ssh://host:2222/team/app');
  expect(shownRemote('/Users/me/mirrors/app.git')).toBe('/Users/me/mirrors/app.git');
  expect(shownRemote('https://gitlab.example.com/glpat-abcdefghijklmnopqrst/x')).toBeNull();
  expect(shownRemote('bad\nurl')).toBeNull();
});

it('names the languages by tracked files, without generated or vendored ones', () => {
  expect(repositoryLanguages(['a.py', 'b.py', 'c.ts', 'vendor/x.go', 'dist/app.js', 'web/app.min.js', 'README.md']))
    .toEqual([{ name: 'Python', share: 0.667 }, { name: 'TypeScript', share: 0.333 }]);
  expect(repositoryLanguages([])).toEqual([]);
});
