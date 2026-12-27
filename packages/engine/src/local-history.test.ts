import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  commitChanges, commitPage, fileDiff, foundFiles, knownBranches, maxCommits, repositoryActivity, repositoryFile, repositoryListing, repositoryStats,
} from '@flow/shared';
import { readCommandHints } from './command-hints.js';
import {
  findFiles, readActivity, readChange, readCommitDiff, readCommitFiles, readFile, readFiles, readLog, readRefs, readStats, viewReason, ViewRefused,
} from './local-history.js';
import { personRepository, type OpenRepository } from './local-repos.js';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

let base: string, root: string, quiet: string, path: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Анна', GIT_AUTHOR_EMAIL: 'a@t.invalid',
  GIT_COMMITTER_NAME: 'Анна', GIT_COMMITTER_EMAIL: 'a@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
const id = (name: string) => git(path, 'rev-parse', name + '^{commit}').trim();
/** A commit of its own time: seconds after the start of 2026, so that the order does not hang on the clock. */
function commit(message: string, seconds: number, more: { files?: Record<string, string | Buffer>; author?: string } = {}) {
  for (const [name, text] of Object.entries(more.files ?? {})) {
    mkdirSync(join(path, name, '..'), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  git(path, 'add', '-A');
  const date = new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
  execFileSync('git', ['commit', '-q', '--allow-empty', '--allow-empty-message', '-m', message], { cwd: path,
    env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, ...more.author && { GIT_AUTHOR_NAME: more.author } } });
  return id('HEAD');
}
async function opened(place = 'app'): Promise<OpenRepository> {
  const found = await personRepository(root, place, quiet, join(base, 'flow'));
  if (!found.ok) throw new Error(found.reason);
  return found;
}
const refused = (work: Promise<unknown>) => work.then(() => 'answered', viewReason);
function snapshot(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(item => {
    const full = join(folder, item.name);
    return item.isDirectory() ? snapshot(full) : [`${full} ${statSync(full).size} ${statSync(full).mtimeMs}`];
  }).sort();
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-history-')));
  root = join(base, 'code');
  quiet = join(base, 'flow', 'quiet');
  path = join(root, 'app');
  for (const folder of [path, quiet]) mkdirSync(folder, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

it('reads the graph page by page: parents, labels and a stranger\'s words made plain', async () => {
  const first = commit('Начало', 1);
  git(path, 'checkout', '-q', '-b', 'fix/one');
  const side = commit('Вбок\u202e\u0007здесь', 3, { author: 'Борис\u200b' });
  git(path, 'checkout', '-q', 'main');
  const straight = commit('', 2, {});
  git(path, 'merge', '-q', '--no-ff', '-m', 'Слияние', 'fix/one');
  git(path, 'tag', '-a', 'v1', '-m', 'Выпуск', first);
  git(path, 'tag', 'notes', git(path, 'hash-object', '-w', '--stdin').trim() || first);
  git(path, 'update-ref', 'refs/remotes/origin/main', first);
  git(path, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const repository = await opened();
  const page = commitPage.parse(await readLog(repository, 0));
  expect(page.more).toBe(false);
  expect(page.commits.map(item => [item.subject, item.parents, item.labels.map(label => label.kind + ':' + label.name + (label.current ? '*' : ''))])).toEqual([
    ['Слияние', [straight, side], ['local:main*']], ['Вбок здесь', [first], ['local:fix/one']], ['', [first], []],
    ['Начало', [], ['remote:origin/main', 'tag:v1']]]);
  expect(page.commits[1]).toMatchObject({ id: side, author: 'Борис', date: '2026-01-01T00:00:03.000Z' });
  // The history of one commit, and one that is not there.
  expect((await readLog(repository, 0, side)).commits.map(item => item.id)).toEqual([side, first]);
  expect((await readLog(repository, 1, side)).commits.map(item => item.id)).toEqual([first]);
  expect(await refused(readLog(repository, 0, 'e'.repeat(40)))).toBe('gone');
  // The digest is one for both pages, and another once a branch moves.
  expect((await readLog(repository, 2)).refs).toBe(page.refs);
  git(path, 'checkout', '-q', '--detach', first);
  const moved = await readLog(repository, 0);
  expect(moved.refs).not.toBe(page.refs);
  expect(moved.commits.at(-1)!.labels[0]).toEqual({ kind: 'head', name: 'HEAD' });
  // Too long to sort in time: git's own order, for the pages after it too, and not joined to the pages before.
  const slow = { ...repository, git: ((args, ...rest) => args.includes('--date-order') ? Promise.reject(new Error('git timed out')) : repository.git(args, ...rest)) as typeof repository.git };
  const plain = await readLog(slow, 0);
  expect(plain.commits.map(item => item.id).sort()).toEqual(moved.commits.map(item => item.id).sort());
  expect((await readLog(repository, 0)).refs).toBe(plain.refs);
  expect(plain.refs).not.toBe(moved.refs);
});

it('cuts a long history into pages and stops at the limit', async () => {
  const lines = ['reset refs/heads/main'];
  for (let at = 0; at < 450; at++) lines.push('commit refs/heads/main', `committer А <a@t.invalid> ${1_770_000_000 + at} +0000`, 'data 1', 'x');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: path, env, input: lines.join('\n') + '\n' });
  const repository = await opened();
  const pages = [await readLog(repository, 0), await readLog(repository, 200), await readLog(repository, 400)];
  expect(pages.map(page => [page.commits.length, page.more])).toEqual([[200, true], [200, true], [50, false]]);
  expect(new Set(pages.flatMap(page => page.commits.map(item => item.id))).size).toBe(450);
  expect(await readLog(repository, maxCommits)).toMatchObject({ commits: [], more: false });
});

it('answers for a repository without a commit', async () => {
  writeFileSync(join(path, 'a.txt'), 'one\n');
  const repository = await opened();
  expect(commitPage.parse(await readLog(repository, 0))).toMatchObject({ commits: [], more: false });
  expect(knownBranches.parse(await readRefs(repository, '', true))).toEqual({ base: null, branches: [], total: 0, counted: false, fetched: null });
  expect(repositoryStats.parse(await readStats(repository))).toMatchObject({ commits: 0, files: 0, lines: 0, people: 0, shallow: false });
  expect(repositoryActivity.parse(await readActivity(repository))).toMatchObject({ days: [], total: 0, truncated: false });
  expect((await readFiles(repository, null, '')).entries).toEqual([{ name: 'a.txt', kind: 'file' }]);
  expect(await readChange(repository, 'a.txt')).toMatchObject({ kind: 'text' });
  git(path, 'add', 'a.txt');
  expect(await readChange(repository, 'a.txt')).toEqual({ kind: 'text', text: git(path, 'diff', '--cached', '--', 'a.txt') });
});

it('lists the person\'s branches and those only a remote has, with what is known without the network', async () => {
  const first = commit('Начало', 1);
  git(path, 'config', 'remote.origin.url', 'https://git.example.com/a.git');
  git(path, 'config', 'remote.team/fork.url', 'https://git.example.com/b.git');
  git(path, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  const second = commit('Второй', 2);
  for (const [ref, at] of [['origin/main', second], ['origin/only/there', second], ['team/fork/x', first], ['left/over', first]] as const) git(path, 'update-ref', 'refs/remotes/' + ref, at);
  git(path, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(path, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  git(path, 'branch', 'правка', first);
  git(path, 'branch', 'x$(id)', first);
  git(path, 'config', 'branch.правка.remote', 'origin');
  git(path, 'config', 'branch.правка.merge', 'refs/heads/gone');
  commit('Третий', 3, { author: 'Борис' });
  const repository = await opened();
  const quick = knownBranches.parse(await readRefs(repository));
  expect(quick).toMatchObject({ base: 'origin/main', total: 6, counted: false });
  expect(quick.branches[0]).toMatchObject({ kind: 'local', name: 'main', current: true, subject: 'Третий', author: 'Борис', upstream: 'origin/main', gone: false, track: null, base: null, usable: true });
  const counted = knownBranches.parse(await readRefs(repository, '', true));
  const named = (name: string) => counted.branches.find(branch => branch.name === name);
  expect(counted.counted).toBe(true);
  expect(named('main')).toMatchObject({ track: { ahead: 1, behind: 0 }, base: { ahead: 1, behind: 0 } });
  expect(named('правка')).toMatchObject({ gone: true, track: null, base: { ahead: 0, behind: 1 }, usable: true });
  // The branch main follows is not a second row; one of a remote is named as `repos.createBranch` takes it.
  expect(named('origin/main')).toBeUndefined();
  expect(named('origin/only/there')).toMatchObject({ kind: 'remote', remote: { name: 'origin', branch: 'only/there' }, usable: true });
  expect(named('team/fork/x')).toMatchObject({ remote: { name: 'team/fork', branch: 'x' } });
  expect(named('left/over')).toMatchObject({ remote: null, usable: false });
  expect(named('x$(id)')).toMatchObject({ usable: false });
  expect(await readRefs(repository, 'ONLY origin')).toMatchObject({ total: 1, branches: [{ name: 'origin/only/there' }] });
  // The date of the clone, then of the last fetch; the empty file of one that failed tells nothing.
  utimesSync(join(path, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 1_760_000_000, 1_760_000_000);
  writeFileSync(join(path, '.git', 'FETCH_HEAD'), '');
  expect((await readRefs(repository)).fetched).toBe(new Date(1_760_000_000_000).toISOString());
  writeFileSync(join(path, '.git', 'FETCH_HEAD'), first + '\t\tbranch \'main\' of x\n');
  utimesSync(join(path, '.git', 'FETCH_HEAD'), 1_770_000_000, 1_770_000_000);
  expect((await readRefs(repository)).fetched).toBe(new Date(1_770_000_000_000).toISOString());
});

it('shows what a commit changed, against its first parent, and the diff of each file', async () => {
  const first = commit('Начало', 1, { files: { 'a.txt': 'one\n', 'gone.txt': 'x\n', 'bin.dat': Buffer.from([0, 1, 2]), 'имя "x".txt': 'q\n' } });
  rmSync(join(path, 'gone.txt'));
  const second = commit('Правка\n\nПодробно\tс табуляцией\u202e\n\nСтрока', 2, { files: { 'a.txt': 'two\n', 'bin.dat': Buffer.from([0, 9]), 'big.txt': 'строка\n'.repeat(60_000) } });
  const repository = await opened();
  expect(commitChanges.parse(await readCommitFiles(repository, first))).toMatchObject({ message: 'Начало', total: 4 });
  expect(await readCommitFiles(repository, second)).toEqual({ message: 'Правка\n\nПодробно\tс табуляцией\n\nСтрока', total: 4, files: [
    { path: 'a.txt', status: 'modified', binary: false, added: 1, removed: 1 }, { path: 'big.txt', status: 'added', binary: false, added: 60_000, removed: 0 },
    { path: 'bin.dat', status: 'modified', binary: true }, { path: 'gone.txt', status: 'deleted', binary: false, added: 0, removed: 1 }] });
  // The repository's own settings do not change how a diff reads.
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.orderFile', '/nowhere'], ['diff.external', 'touch ' + join(base, 'ran')], ['color.ui', 'always']]) git(path, 'config', key!, value!);
  const settled = await opened();
  expect(fileDiff.parse(await readCommitDiff(settled, second, 'a.txt'))).toEqual({ kind: 'text',
    text: 'diff --git a/a.txt b/a.txt\nindex 5626abf..f719efd 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n' });
  expect(await readCommitDiff(settled, first, 'имя "x".txt')).toMatchObject({ kind: 'text' });
  expect(await readCommitDiff(settled, second, 'bin.dat')).toEqual({ kind: 'binary' });
  expect(await readCommitDiff(settled, second, 'big.txt')).toEqual({ kind: 'large' });
  expect(existsSync(join(base, 'ran'))).toBe(false);
  for (const file of ['имя "x".txt', '*.txt', '../x', ':/']) expect(await refused(readCommitDiff(settled, second, file)), file).toBe('gone');
  expect(await refused(readCommitFiles(settled, 'e'.repeat(40)))).toBe('gone');
  expect(await refused(readCommitFiles(settled, '--output=' + join(base, 'ran')))).toBe('gone');
  // A merge shows what it brought to the branch it was made on.
  for (const key of ['diff.external', 'diff.orderFile']) git(path, 'config', '--unset', key);
  git(path, 'checkout', '-q', '-b', 'side', first);
  commit('Вбок', 3, { files: { 'side.txt': 's\n' } });
  git(path, 'checkout', '-q', 'main');
  git(path, 'merge', '-q', '--no-ff', '-m', 'Слияние', 'side');
  expect((await readCommitFiles(await opened(), id('HEAD'))).files.map(file => file.path)).toEqual(['side.txt']);
});

it('reads folders and files of the disk and of any commit, and follows no link', async () => {
  const text = '\ufeffимпорт\r\n';
  symlinkSync('/etc/passwd', join(path, 'link'));
  const first = commit('Начало', 1, { files: { 'src/a.ts': text, 'src/deep/b.ts': 'b\n', 'z.txt': 'z\n', 'bin.dat': Buffer.from([0, 1]), 'big.txt': 'x'.repeat(1_048_577) } });
  rmSync(join(path, 'src'), { recursive: true });
  const later = commit('Убрать src', 2);
  writeFileSync(join(path, 'new.txt'), 'новый\n');
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside', 'secret.txt'), 'secret\n');
  symlinkSync(join(base, 'outside'), join(path, 'out'));
  const repository = await opened();
  expect(repositoryListing.parse(await readFiles(repository, first, ''))).toEqual({ truncated: false, entries: [
    { name: 'src', kind: 'folder' }, { name: 'big.txt', kind: 'file' }, { name: 'bin.dat', kind: 'file' }, { name: 'link', kind: 'link' }, { name: 'z.txt', kind: 'file' }] });
  expect((await readFiles(repository, first, 'src')).entries).toEqual([{ name: 'deep', kind: 'folder' }, { name: 'a.ts', kind: 'file' }]);
  expect((await readFiles(repository, null, '')).entries.map(entry => entry.kind + ':' + entry.name)).toEqual(
    ['file:big.txt', 'file:bin.dat', 'link:link', 'file:new.txt', 'link:out', 'file:z.txt']);
  for (const [at, dir] of [[later, 'src'], [first, 'z.txt'], [null, 'src'], [null, 'out'], [null, '.git'], ['e'.repeat(40), '']] as const)
    expect(await refused(readFiles(repository, at, dir)), dir).toBe('gone');

  expect(repositoryFile.parse(await readFile(repository, first, 'src/a.ts'))).toEqual({ kind: 'text', text, bytes: Buffer.byteLength(text) });
  for (const at of [first, null]) {
    expect(await readFile(repository, at, 'link')).toEqual({ kind: 'link', target: '/etc/passwd' });
    expect(await readFile(repository, at, 'bin.dat')).toEqual({ kind: 'binary', bytes: 2 });
    expect(await readFile(repository, at, 'big.txt')).toEqual({ kind: 'large', bytes: 1_048_577 });
    expect(await readFile(repository, at, 'z.txt')).toMatchObject({ kind: 'text', text: 'z\n' });
    for (const file of ['nothing.txt', 'out/secret.txt', '*.txt']) expect(await refused(readFile(repository, at, file)), file).toBe('gone');
  }
  // A file with a second name, as a package store keeps them, is the person's file all the same.
  linkSync(join(path, 'new.txt'), join(path, 'twin.txt'));
  expect(await readFile(repository, null, 'twin.txt')).toMatchObject({ kind: 'text', text: 'новый\n' });

  // Flow's folder and Codex's of the person stay closed also in a repository that holds them.
  mkdirSync(join(path, '.codex'));
  writeFileSync(join(path, '.codex', 'auth.json'), '{}\n');
  const closed = { ...repository, closed: [join(path, '.codex')] };
  expect((await readFiles(closed, null, '')).entries.map(entry => entry.name)).not.toContain('.codex');
  expect((await findFiles(closed, null, 'auth')).files).toEqual([]);
  expect(await refused(readFiles(closed, null, '.codex'))).toBe('gone');
  expect(await refused(readFile(closed, null, '.codex/auth.json'))).toBe('gone');
  expect(await refused(readChange(closed, '.codex/auth.json'))).toBe('gone');
});

it('finds files by every word of the query, first those with it in the name', async () => {
  const first = commit('Начало', 1, { files: { '.gitignore': 'dist/\n', 'src/refund/list.ts': '', 'src/Refund.ts': '', 'docs/возврат.md': '', 'old/refund.ts': '' } });
  rmSync(join(path, 'old'), { recursive: true });
  mkdirSync(join(path, 'dist'));
  for (const file of ['dist/refund.js', 'src/refund-new.ts']) writeFileSync(join(path, file), '');
  const repository = await opened();
  expect(foundFiles.parse(await findFiles(repository, null, 'refund'))).toEqual({ files: ['src/Refund.ts', 'src/refund-new.ts', 'src/refund/list.ts'], total: 3, truncated: false });
  expect((await findFiles(repository, first, 'refund')).files).toEqual(['old/refund.ts', 'src/Refund.ts', 'src/refund/list.ts']);
  expect((await findFiles(repository, null, 'list refund')).files).toEqual(['src/refund/list.ts']);
  // The disk may keep «й» as two characters.
  expect((await findFiles(repository, null, 'ВОЗВРАТ'.normalize('NFD'))).files).toEqual(['docs/возврат.md']);
});

it('shows the diff of a file the folder changed, as git does, and of none it did not', async () => {
  commit('Начало', 1, { files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  writeFileSync(join(path, 'a.txt'), 'two\n');
  writeFileSync(join(path, 'new.txt'), 'new\n');
  const repository = await opened();
  expect(await readChange(repository, 'a.txt')).toEqual({ kind: 'text', text: git(path, 'diff', 'HEAD', '--', 'a.txt') });
  expect(await readChange(repository, 'new.txt')).toMatchObject({ kind: 'text', text: expect.stringContaining('+new\n') as string });
  for (const file of ['b.txt', 'nothing', '../outside']) expect(await refused(readChange(repository, file)), file).toBe('gone');
});

it('counts the repository and its year, and leaves the repository as it was', async () => {
  commit('Начало', 1, { files: { 'src/a.ts': 'one\ntwo\n', 'src/b.go': 'x\n', 'node_modules/x.js': 'x'.repeat(100), 'bin.dat': Buffer.from([0, 1]) } });
  commit('Второй', 86_400 * 2, { author: 'Борис' });
  commit('Третий', 86_400 * 2 + 5);
  git(path, 'branch', 'side');
  git(path, 'checkout', '-q', 'side');
  commit('Вбок', 86_400 * 3);
  git(path, 'checkout', '-q', 'main');
  const before = snapshot(path);
  const repository = await opened();
  const stats = repositoryStats.parse(await readStats(repository));
  expect(stats).toMatchObject({ commits: 3, files: 4, lines: 4, bytes: 8 + 2 + 100 + 2, people: 2, shallow: false,
    authors: [{ name: 'Анна', commits: 2 }, { name: 'Борис', commits: 1 }], languages: [{ name: 'TypeScript', bytes: 8 }, { name: 'Go', bytes: 2 }] });
  const now = new Date(2026, 5, 1, 12);
  const year = repositoryActivity.parse(await readActivity(repository, now));
  // Commits of every branch, the ones on no branch of the folder's own too.
  expect(year).toMatchObject({ total: 4, truncated: false, to: '2026-06-01', from: '2025-05-27' });
  expect(year.days.reduce((sum, day) => sum + day.commits, 0)).toBe(4);
  expect(await readActivity(repository, now, 2)).toMatchObject({ total: 2, truncated: true });
  expect((await readActivity(repository, new Date(2028, 0, 1))).total).toBe(0);
  for (const work of [readLog(repository, 0), readRefs(repository, '', true), readCommitFiles(repository, id('HEAD')), findFiles(repository, null, 'a'), readFile(repository, null, 'src/a.ts')]) await work;
  expect(snapshot(path)).toEqual(before);
});

it('says why there is no answer', () => {
  expect(['git timed out', 'git output too large', 'Unknown file', 'git failed'].map(text => viewReason(new Error(text)))).toEqual(['time', 'large', 'gone', 'git']);
  expect(viewReason(new ViewRefused('replaced'))).toBe('replaced');
});

it('offers commands by the files of the repository, without running or trusting them', async () => {
  const hints = (files: Record<string, string>) => {
    rmSync(path, { recursive: true });
    mkdirSync(path);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
    return readCommandHints({ path });
  };
  expect(await hints({ 'package.json': JSON.stringify({ packageManager: 'pnpm@11.1.0', scripts: { build: 'x', test: 'y', 'test; rm -rf ~': 'z' } }), 'pnpm-lock.yaml': '' }))
    .toEqual({ setup: ['pnpm install --frozen-lockfile'], build: ['pnpm run build'], test: ['pnpm run test'] });
  expect(await hints({ 'package.json': '{"scripts":{"check":"x"}}', 'package-lock.json': '{}' })).toEqual({ setup: ['npm ci'], build: [], test: ['npm run check'] });
  expect(await hints({ 'package.json': '[broken' })).toEqual({ setup: [], build: [], test: [] });
  expect(await hints({ 'package.json': 'null' })).toEqual({ setup: [], build: [], test: [] });
  expect(await hints({ 'go.mod': 'module x\n', Makefile: 'VAR := build\nbuild: deps\n\tgo build\ntest check:\n\tgo test\n' }))
    .toEqual({ setup: ['go mod download'], build: ['go build ./...', 'make build'], test: ['go test ./...', 'make test'] });
  expect(await hints({ 'Cargo.toml': '' })).toEqual({ setup: ['cargo fetch'], build: ['cargo build'], test: ['cargo test'] });
  expect(await hints({ 'pyproject.toml': '[tool.poetry]\n' })).toEqual({ setup: ['poetry install'], build: [], test: ['poetry run pytest'] });
  expect(await hints({ 'pyproject.toml': '[project]\n', 'uv.lock': '' })).toMatchObject({ setup: ['uv sync'] });
  expect(await hints({ 'build.gradle.kts': '', gradlew: '' })).toEqual({ setup: [], build: ['./gradlew assemble'], test: ['./gradlew test'] });
  expect(await hints({ 'pom.xml': '' })).toEqual({ setup: [], build: ['mvn package -DskipTests'], test: ['mvn test'] });
  // A link is not read: it may lead out of the repository.
  await hints({});
  writeFileSync(join(base, 'package.json'), '{"scripts":{"build":"x"}}');
  symlinkSync(join(base, 'package.json'), join(path, 'package.json'));
  expect(await readCommandHints({ path })).toEqual({ setup: [], build: [], test: [] });
});
