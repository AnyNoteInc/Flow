import { lstat, mkdir, mkdtemp, opendir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { runId } from '@flow/shared';

const configFile = 'checkout.json';
const base = { currency: 'RUB', preventDuplicateCharge: false, checkRepeatedSubmit: false };
const serialize = (value: typeof base) => JSON.stringify(value, null, 2) + '\n';
type Identity = { ino: number; dev: number };
async function directory(path: string, expected?: Identity) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || (expected && (stat.ino !== expected.ino || stat.dev !== expected.dev))) {
    throw new Error('Untrusted workspace path');
  }
  return { ino: stat.ino, dev: stat.dev };
}
async function regular(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw new Error('Untrusted worktree file');
  return readFile(path, 'utf8');
}

// Only the tiny, freshly created fixture is accepted here. Git can write into
// several subdirectories, including fan-out object paths and reflogs.
async function metadata(root: string, initial?: Map<string, Identity>) {
  const seen = new Map<string, Identity>();
  let count = 0;
  async function walk(path: string, depth = 0) {
    if (depth > 8) throw new Error('Unexpected Git metadata');
    seen.set(path, await directory(path, initial?.get(path)));
    for await (const entry of await opendir(path)) {
      const child = join(path, entry.name);
      if (++count > 256 || ['alternates', 'http-alternates', 'config.worktree'].includes(entry.name)) {
        throw new Error('Unexpected Git metadata');
      }
      if (entry.isDirectory()) await walk(child, depth + 1);
      else {
        const stat = await lstat(child);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw new Error('Untrusted Git metadata');
      }
    }
  }
  await walk(root);
  if (initial) for (const path of initial.keys()) {
    if (!seen.has(path)) throw new Error('Missing Git directory');
  }
  return seen;
}

function git(path: string, profile: string) {
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env: Record<string, string> = {
    HOME: profile, USERPROFILE: profile, XDG_CONFIG_HOME: profile, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: empty, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_TEMPLATE_DIR: '',
    GIT_AUTHOR_NAME: 'Flow Test', GIT_AUTHOR_EMAIL: 'demo@flow.invalid',
    GIT_COMMITTER_NAME: 'Flow Test', GIT_COMMITTER_EMAIL: 'demo@flow.invalid',
    GIT_CEILING_DIRECTORIES: profile, LC_ALL: 'C',
    PATH: process.platform === 'win32' ? process.env.PATH ?? '' : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return simpleGit({ baseDir: path, allowEnvironment: Object.keys(env), timeout: { block: 15000 }, maxConcurrentProcesses: 1,
    config: ['core.hooksPath=' + empty, 'core.fsmonitor=false'], allowConfig: ['core.hooksPath', 'core.fsmonitor'],
  }).env(env);
}

// This is an isolated local fixture. A configured checkout, remote or user's Git config is never used.
// TODO(open-question-5): repository provider and authorization for corporate clones.
export async function createSampleWorktree(home: string, id: string) {
  runId.parse(id);
  const root = join(home, 'workspace');
  const repos = join(root, 'repos');
  const trees = join(root, 'worktrees');
  const rootIdentity = await directory(root);
  const reposIdentity = await directory(repos);
  const treesIdentity = await directory(trees);
  const repo = await mkdtemp(join(repos, 'sample-'));
  const repoIdentity = await directory(repo);
  const path = join(trees, id);
  const branch = 'flow/payment-' + id;
  let treeIdentity: Identity | undefined;
  let closed = false;
  async function check() {
    await directory(root, rootIdentity);
    await directory(repos, reposIdentity);
    await directory(trees, treesIdentity);
    await directory(repo, repoIdentity);
    if (treeIdentity) await directory(path, treeIdentity);
  }
  async function close() {
    if (closed) return;
    await check();
    closed = true;
    // Both directories belong to this run. Removing both also removes the worktree registration.
    if (treeIdentity) await rm(path, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
  try {
    await mkdir(path, { mode: 0o700 });
    treeIdentity = await directory(path);
    const origin = git(repo, repo);
    await origin.raw(['init', '--quiet', '--initial-branch=main', '.']);
    await writeFile(join(repo, configFile), serialize(base), { flag: 'wx', mode: 0o600 });
    await origin.raw(['add', '--', configFile]);
    await origin.raw(['commit', '--quiet', '--no-gpg-sign', '-m', 'Create the sample checkout']);
    await origin.raw(['worktree', 'add', '-q', '-b', branch, path, 'HEAD']);
    const rootGit = join(repo, '.git');
    const originalDirectories = await metadata(rootGit);
    const common = join(rootGit, 'worktrees', id, 'commondir');
    const originalCommon = await regular(common);
    const settings = join(rootGit, 'config');
    const link = join(path, '.git');
    const originalConfig = await regular(settings);
    const originalLink = await regular(link);
    const local = git(path, repo);
    const file = join(path, configFile);
    const baseCommit = (await local.raw(['rev-parse', 'HEAD'])).trim();
    const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', baseCommit];
    let recorded: { revision: string; diff: string } | undefined;
    let expected = serialize(base);
    async function verify() {
      if (closed) throw new Error('Closed worktree');
      await check();
      await metadata(rootGit, originalDirectories);
      if (await regular(common) !== originalCommon || await regular(settings) !== originalConfig || await regular(link) !== originalLink ||
          await regular(file) !== expected || await realpath(file) !== join(await realpath(path), configFile)) {
        throw new Error('Worktree changed outside rehearsal');
      }
    }
    async function apply(round: number) {
      await verify();
      const config = { ...base, preventDuplicateCharge: true, checkRepeatedSubmit: round >= 2 };
      expected = serialize(config);
      await writeFile(file, expected);
      await verify();
      const diff = await local.raw([...diffArgs, '--', configFile]);
      if (!diff.includes('+  "preventDuplicateCharge": true') || diff.length > 32768) throw new Error('Missing sample patch');
      const tests = checkPayments(JSON.parse(await regular(file)));
      return { diff, tests };
    }
    async function commit(approvedDiff: string) {
      await verify();
      const ref = (await local.raw(['symbolic-ref', '--short', 'HEAD'])).trim();
      const tip = (await local.raw(['rev-parse', 'HEAD'])).trim();
      if (ref !== branch || tip !== (recorded?.revision ?? baseCommit)) throw new Error('Unexpected branch or revision');
      if (recorded) {
        if (recorded.diff !== approvedDiff) throw new Error('Unapproved diff');
        return recorded.revision;
      }
      if ((await local.raw(['diff', '--cached', '--name-only', '--no-ext-diff', 'HEAD'])).trim()) {
        throw new Error('Unexpected staged changes');
      }
      if (!approvedDiff || await local.raw([...diffArgs, '--']) !== approvedDiff) throw new Error('Unapproved diff');
      await verify();
      await local.raw(['add', '--', configFile]);
      await verify();
      await local.raw(['commit', '--quiet', '--no-gpg-sign', '-m', 'Prevent duplicate checkout charges', '--only', '--', configFile]);
      const revision = (await local.raw(['rev-parse', 'HEAD'])).trim();
      if (!/^[a-f0-9]{40,64}$/.test(revision) ||
          (await local.raw(['rev-parse', 'HEAD^'])).trim() !== baseCommit ||
          (await local.raw(['symbolic-ref', '--short', 'HEAD'])).trim() !== branch ||
          await local.raw([...diffArgs, revision, '--']) !== approvedDiff) throw new Error('Unapproved commit');
      await verify();
      recorded = { revision, diff: approvedDiff };
      return revision;
    }
    return { path, branch, apply, commit, close };
  } catch (error) {
    await close();
    throw error;
  }
}
export type SampleWorktree = Awaited<ReturnType<typeof createSampleWorktree>>;

function checkPayments(config: typeof base) {
  const orders = new Set<string>();
  let charges = 0;
  function submit(order: string) {
    if (config.preventDuplicateCharge && orders.has(order)) return;
    orders.add(order);
    charges++;
  }
  submit('one');
  submit('one');
  if (charges !== 1) throw new Error('Duplicate charge');
  const tests = ['Повторное нажатие списывает оплату один раз'];
  if (config.checkRepeatedSubmit) {
    for (const id of ['two', 'one', 'two']) submit(id);
    if (Number(charges) !== 2) throw new Error('Broken checkout');
    tests.push('Новый заказ оплачивается, повтор подтверждённого заказа отклонён');
  }
  return tests;
}
