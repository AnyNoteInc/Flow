import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runWorkingCopy, workingChanges, workingDiff } from './changes.js';
import { findInCopy } from './local-history.js';
import { execFile } from 'node:child_process';

let home: string, run: string, tree: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-changes-')));
  run = randomUUID();
  const repo = join(home, 'workspace', 'repos', 'pay-api');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(home, 'workspace', 'worktrees'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'Refund.java'), 'class Refund {\n  int amount;\n}\n');
  writeFileSync(join(repo, 'Old notes.md'), 'удалить\n');
  writeFileSync(join(repo, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
  writeFileSync(join(repo, 'big.txt'), 'line\n'.repeat(10));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Start');
  tree = join(home, 'workspace', 'worktrees', run);
  git(repo, 'worktree', 'add', '-q', '-b', 'flow/fix-' + run, tree);
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

it('lists what changed against HEAD and shows each file as git diff does', async () => {
  writeFileSync(join(tree, 'Refund.java'), 'class Refund {\n  long amount;\n  boolean done;\n}\n');
  rmSync(join(tree, 'Old notes.md'));
  writeFileSync(join(tree, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 9]));
  writeFileSync(join(tree, 'big.txt'), 'строка с данными\n'.repeat(40_000));
  writeFileSync(join(tree, 'Новый тест.java'), 'class Test {}\n');
  writeFileSync(join(tree, 'blob.bin'), Buffer.from([0, 1, 2]));
  writeFileSync(join(tree, 'huge.log'), 'x'.repeat(2_000_000));
  // A nested repository is named as one, and entered by nobody.
  mkdirSync(join(tree, 'vendor'));
  git(join(tree, 'vendor'), 'init', '-q');
  writeFileSync(join(tree, 'vendor', 'inside.txt'), 'x');
  const copy = (await runWorkingCopy(home, 'workspace', run))!;
  const { files, truncated } = await workingChanges(copy);
  expect(truncated).toBe(false);
  expect(files).toEqual([
    { path: 'big.txt', status: 'modified', binary: false, added: 40_000, removed: 10 },
    { path: 'blob.bin', status: 'added', binary: true },
    { path: 'huge.log', status: 'added', binary: false, large: true },
    { path: 'logo.png', status: 'modified', binary: true },
    { path: 'Old notes.md', status: 'deleted', binary: false, added: 0, removed: 1 },
    { path: 'Refund.java', status: 'modified', binary: false, added: 2, removed: 1 },
    { path: 'vendor', status: 'added', binary: false, nested: true },
    { path: 'Новый тест.java', status: 'added', binary: false, added: 1, removed: 0 },
  ]);
  for (const path of ['Refund.java', 'Old notes.md'])
    expect(await workingDiff(copy, path)).toEqual({ kind: 'text', text: git(tree, 'diff', 'HEAD', '--', path) });
  const fresh = await workingDiff(copy, 'Новый тест.java');
  expect(fresh.kind === 'text' && fresh.text).toContain('+class Test {}');
  expect(await workingDiff(copy, 'logo.png')).toEqual({ kind: 'binary' });
  expect(await workingDiff(copy, 'big.txt')).toEqual({ kind: 'large' });
  expect(await workingDiff(copy, 'huge.log')).toEqual({ kind: 'large' });
  // Only a listed file can be read.
  await expect(workingDiff(copy, 'vendor/inside.txt')).rejects.toThrow('Unknown file');
  await expect(workingDiff(copy, 'vendor')).rejects.toThrow('Unknown file');
  await expect(workingDiff(copy, '../../../etc/hosts')).rejects.toThrow('Unknown file');
});

it('runs no program the working copy names and accepts only a worktree Flow registered', async () => {
  const marker = join(home, 'ran');
  writeFileSync(join(tree, '.gitattributes'), '*.java diff=evil filter=evil\n');
  // Even a program the clone's own settings name for that attribute stays unused.
  for (const key of ['diff.evil.textconv', 'diff.evil.command', 'filter.evil.clean']) git(tree, 'config', key, 'touch ' + marker);
  writeFileSync(join(tree, 'Refund.java'), 'class Refund {}\n');
  const copy = (await runWorkingCopy(home, 'workspace', run))!;
  await workingDiff(copy, 'Refund.java');
  expect(existsSync(marker)).toBe(false);
  expect(await runWorkingCopy(home, 'workspace', randomUUID())).toBeUndefined();
  const stray = randomUUID();
  mkdirSync(join(home, 'workspace', 'worktrees', stray));
  expect(await runWorkingCopy(home, 'workspace', stray)).toBeUndefined();
});

// What git itself prints for a new file, exit code 1 included.
const noIndex = (cwd: string, path: string) => new Promise<string>(resolve =>
  execFile('git', ['-c', 'core.quotePath=false', 'diff', '--no-index', '--', '/dev/null', path], { cwd, env }, (_error, stdout) => resolve(stdout)));

it('builds the diff of a new file as git does, without asking git to read it', async () => {
  const files: [string, string | Buffer][] = [['plain.txt', 'one\ntwo\n'], ['no end.txt', 'last line'], ['empty.txt', ''],
    ['Новый файл.md', 'привет\n'], ['quote"d.txt', 'x\n'], ['run.sh', '#!/bin/sh\necho hi\n']];
  for (const [name, content] of files) writeFileSync(join(tree, name), content);
  chmodSync(join(tree, 'run.sh'), 0o755);
  symlinkSync('plain.txt', join(tree, 'link'));
  const copy = (await runWorkingCopy(home, 'workspace', run))!;
  for (const path of [...files.map(([name]) => name), 'link'])
    expect(await workingDiff(copy, path), path).toEqual({ kind: 'text', text: await noIndex(tree, path) });
});

it('reads no file outside the working copy, through a link, a hard link or a pipe', async () => {
  const secret = join(home, 'secret.txt');
  writeFileSync(secret, 'SECRET\n');
  mkdirSync(join(tree, 'dir'));
  writeFileSync(join(tree, 'dir', 'id.txt'), 'inside\n');
  const copy = (await runWorkingCopy(home, 'workspace', run))!;
  expect((await workingChanges(copy)).files.map(file => file.path)).toContain('dir/id.txt');
  // The folder becomes a link to the outside after the list was read.
  rmSync(join(tree, 'dir'), { recursive: true });
  mkdirSync(join(home, 'outside'));
  writeFileSync(join(home, 'outside', 'id.txt'), 'SECRET\n');
  symlinkSync(join(home, 'outside'), join(tree, 'dir'));
  await expect(workingDiff(copy, 'dir/id.txt')).rejects.toThrow('Unknown file');
  execFileSync('ln', [secret, join(tree, 'hard.txt')]);
  execFileSync('mkfifo', [join(tree, 'pipe')]);
  const { files } = await workingChanges(copy);
  expect(files.map(file => file.path)).not.toContain('hard.txt');
  expect(files.map(file => file.path)).not.toContain('pipe');
  expect(JSON.stringify(files)).not.toContain('SECRET');
});

it('finds files of a working copy by name, new ones too, and neither ignored nor removed ones', async () => {
  mkdirSync(join(tree, 'src'));
  writeFileSync(join(tree, 'src', 'RefundTest.java'), 'class RefundTest {}\n');
  writeFileSync(join(tree, '.gitignore'), 'build/\n');
  mkdirSync(join(tree, 'build'));
  writeFileSync(join(tree, 'build', 'Refund.class'), 'x');
  rmSync(join(tree, 'Old notes.md'));
  const copy = (await runWorkingCopy(home, 'workspace', run))!;
  expect(await findInCopy(copy, 'refund')).toEqual({ files: ['Refund.java', 'src/RefundTest.java'], total: 2, truncated: false });
  expect((await findInCopy(copy, 'src test')).files).toEqual(['src/RefundTest.java']);
  expect((await findInCopy(copy, 'notes')).files).toEqual([]);
});
