import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize } from 'node:path';
import { z } from 'zod';
import { simpleGit } from 'simple-git';
import { proposedFile, type ProposedFile, runId, workspaceLocation, type WorkspaceLocation } from '@flow/shared';
import { removeFolder } from './remove-folder.js';

const configFile = 'checkout.json';
const marker = '.flow-rehearsal';
const identity = z.strictObject({ ino: z.number(), dev: z.number() });
const ownership = z.strictObject({ id: runId, home: identity, repo: identity, tree: identity });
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
export async function prepareWorkspace(home: string, location: WorkspaceLocation) {
  const root = join(home, workspaceLocation.parse(location));
  await directory(home);
  for (const folder of [root, join(root, 'repos'), join(root, 'worktrees')]) {
    try { await mkdir(folder, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await directory(folder);
  }
}

export async function createSampleWorktree(home: string, id: string, location: WorkspaceLocation = 'workspace') {
  runId.parse(id);
  const root = join(home, workspaceLocation.parse(location));
  const repos = join(root, 'repos');
  const trees = join(root, 'worktrees');
  const homeIdentity = await directory(home);
  const rootIdentity = await directory(root);
  const reposIdentity = await directory(repos);
  const treesIdentity = await directory(trees);
  const repo = join(repos, 'sample-' + id);
  await mkdir(repo, { mode: 0o700 });
  const repoIdentity = await directory(repo);
  const path = join(trees, id);
  const branch = 'flow/payment-' + id;
  let treeIdentity: Identity | undefined;
  let closed = false;
  async function check(includeTree = true) {
    await directory(home, homeIdentity);
    await directory(root, rootIdentity);
    await directory(repos, reposIdentity);
    await directory(trees, treesIdentity);
    await directory(repo, repoIdentity);
    if (treeIdentity && includeTree) await directory(path, treeIdentity);
  }
  async function close() {
    if (closed) return;
    await check();
    closed = true;
    // Both directories belong to this run. Removing both also removes the worktree registration.
    // A terminal of the session may have worked in them, and what it started may still write there.
    if (treeIdentity) await removeFolder(path);
    await check(false);
    await removeFolder(repo);
  }
  try {
    await mkdir(path, { mode: 0o700 });
    treeIdentity = await directory(path);
    await check();
    await writeFile(join(repo, marker), JSON.stringify({ id, home: homeIdentity, repo: repoIdentity, tree: treeIdentity }),
      { flag: 'wx', mode: 0o600 });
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
    const original = await lstat(file);
    async function verify() {
      if (closed) throw new Error('Closed worktree');
      await check();
      await metadata(rootGit, originalDirectories);
      const current = await lstat(file);
      if (current.dev !== original.dev || current.ino !== original.ino || await regular(common) !== originalCommon || await regular(settings) !== originalConfig || await regular(link) !== originalLink ||
          await regular(file) !== expected || await realpath(file) !== join(await realpath(path), configFile)) {
        throw new Error('Worktree changed outside rehearsal');
      }
    }
    async function apply(round: number, proposal?: ProposedFile, authorize?: () => void) {
      await verify();
      const input = proposal && proposedFile.parse(proposal);
      if (input && input.path !== configFile) throw new Error('Unexpected file');
      const config = input ? z.strictObject({ currency: z.literal('RUB'), preventDuplicateCharge: z.literal(true),
        checkRepeatedSubmit: z.boolean() }).parse(JSON.parse(input.content)) :
        { ...base, preventDuplicateCharge: true, checkRepeatedSubmit: round >= 2 };
      const handle = await open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const actual = await handle.stat();
        if (actual.ino !== original.ino || actual.dev !== original.dev || !actual.isFile() || actual.nlink !== 1)
          throw new Error('Changed author target');
        expected = serialize(config);
        authorize?.();
        await handle.truncate();
        await handle.writeFile(expected);
      } finally { await handle.close(); }
      await verify();
      const diff = await local.raw([...diffArgs, '--', configFile]);
      if (!diff.includes('+  "preventDuplicateCharge": true') || diff.length > 32768) throw new Error('Missing sample patch');
      const tests = checkPayments(JSON.parse(await regular(file)));
      return { diff, tests };
    }
    async function verifyDiff(proposed: string) {
      await verify();
      if (!proposed || (await readdir(path)).sort().join() !== '.git,checkout.json' ||
          (await local.raw(['rev-parse', 'HEAD'])).trim() !== baseCommit ||
          (await local.raw(['symbolic-ref', '--short', 'HEAD'])).trim() !== branch ||
          (await local.raw(['diff', '--cached', '--name-only', '--no-ext-diff', 'HEAD'])).trim() ||
          await local.raw([...diffArgs, '--']) !== proposed) throw new Error('Stale review');
      await verify();
    }
    async function commit(approvedDiff: string, authorize?: () => void) {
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
      authorize?.();
      await local.raw(['add', '--', configFile]);
      await verify();
      authorize?.();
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
    return { path, branch, apply, verifyDiff, commit, close };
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


// Recovery never invokes Git or follows a path supplied by a marker or .git.
// Rebuild every deletion path from the trusted home and the run identifier.
async function workspace(home: string, location: WorkspaceLocation) {
  const root = join(home, workspaceLocation.parse(location));
  const repos = join(root, 'repos');
  const trees = join(root, 'worktrees');
  const homeId = await directory(home);
  const rootId = await directory(root);
  const reposId = await directory(repos);
  const treesId = await directory(trees);
  return { repos, trees, async check() {
    await directory(home, homeId);
    await directory(root, rootId);
    await directory(repos, reposId);
    await directory(trees, treesId);
  } };
}

async function locations(home: string): Promise<WorkspaceLocation[]> {
  await directory(home);
  const alt = join(home, 'workspace-alt');
  if (!await optionalDirectory(alt)) return ['workspace'];
  if (!await optionalDirectory(join(alt, 'repos')) || !await optionalDirectory(join(alt, 'worktrees'))) return ['workspace'];
  return ['workspace', 'workspace-alt'];
}

export async function sampleIds(home: string) {
  const areas = await locations(home);
  return new Set((await Promise.all(areas.map(name => idsInWorkspace(home, name)))).flatMap(ids => [...ids]));
}

async function idsInWorkspace(home: string, location: WorkspaceLocation) {
  const { repos, trees } = await workspace(home, location);
  const ids = new Set<string>();
  for (const name of await readdir(repos)) {
    if (name.startsWith('sample-') && runId.safeParse(name.slice(7)).success) ids.add(name.slice(7));
  }
  for (const name of await readdir(trees)) if (runId.safeParse(name).success) ids.add(name);
  return ids;
}

async function optionalDirectory(path: string) {
  try { return await directory(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function removeStrandedSample(home: string, id: string) {
  runId.parse(id);
  for (const location of await locations(home)) await removeSample(home, location, id);
}
async function removeSample(home: string, location: WorkspaceLocation, id: string) {
  const { repos, trees, check } = await workspace(home, location);
  const path = join(trees, id);
  let repo = join(repos, 'sample-' + id);
  const tree = await optionalDirectory(path);
  let sample = await optionalDirectory(repo);
  if (sample) {
    const recorded = ownership.parse(JSON.parse(await regular(join(repo, marker))));
    if (recorded.id !== id) throw new Error('Mismatched sample owner');
    await directory(home, recorded.home);
    await directory(repo, recorded.repo);
    if (tree) await directory(path, recorded.tree);
  } else {
    if (!tree) return;
    // Earlier builds used mkdtemp names. Require a bidirectional Git link,
    // the original fixture and the run-specific branch for these only.
    const link = await regular(join(path, '.git'));
    if (!link.startsWith('gitdir: ')) throw new Error('Missing sample registration');
    const target = normalize(link.slice(8).trim());
    const name = basename(dirname(dirname(dirname(target))));
    if (!/^sample-[a-zA-Z0-9]{6}$/.test(name)) throw new Error('Unrecognized sample repository');
    repo = join(repos, name);
    sample = await directory(repo);
    const registry = join(repo, '.git/worktrees', id);
    await metadata(join(repo, '.git'));
    if (target !== join(await realpath(repos), name, '.git/worktrees', id) ||
        normalize((await regular(join(registry, 'gitdir'))).trim()) !== join(await realpath(trees), id, '.git') ||
        (await regular(join(registry, 'HEAD'))).trim() !== 'ref: refs/heads/flow/payment-' + id ||
        await regular(join(repo, configFile)) !== serialize(base)) throw new Error('Foreign sample repository');
  }
  await check();
  await directory(repo, sample);
  if (tree) {
    await directory(path, tree);
    await removeFolder(path);
  }
  await check();
  await directory(repo, sample);
  await removeFolder(repo);
}
