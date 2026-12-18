import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { Storage } from '@flow/db';
import {
  repositoryCommit, repositoryRecord, repositorySlot, runId, workspaceLocation,
  type RepositorySlot, type RepositoryBinding, type RepositoryRecord, type WorkspaceLocation,
} from '@flow/shared';

const runGit = promisify(execFile);
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

function identity(path: string, final = path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || realpathSync(path) !== path) throw new Error('Unsafe project root');
  return hash(JSON.stringify([final, info.dev, info.ino, info.birthtimeMs]));
}
function regular(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 131_072) throw new Error('Unsafe project file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const now = fstatSync(fd);
    if (!now.isFile() || now.dev !== info.dev || now.ino !== info.ino || now.nlink !== 1 || now.size !== info.size)
      throw new Error('Replaced project file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function treeDigest(root: string, final = root) {
  const rows: string[] = [];
  function scan(folder: string, depth: number) {
    if (depth > 9) throw new Error('Project nesting');
    rows.push(identity(folder, join(final, relative(root, folder))));
    for (const name of readdirSync(folder).sort()) {
      if (rows.length > 384) throw new Error('Unexpected project content');
      const path = join(folder, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) scan(path, depth + 1);
      else rows.push(hash(JSON.stringify([join(final, relative(root, path)), entry.dev, entry.ino, entry.birthtimeMs, hash(regular(path))])));
    }
  }
  scan(root, 0);
  return hash(JSON.stringify(rows));
}

// Only locally generated sample repositories are accepted. Commands from the
// settings form, global Git config, credential helpers and hooks are excluded.
async function git(cwd: string, ...args: string[]) {
  identity(cwd);
  const windows = process.platform === 'win32';
  const empty = windows ? 'NUL' : '/dev/null';
  const env = {
    HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', GIT_TEMPLATE_DIR: '', GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Flow', GIT_AUTHOR_EMAIL: 'demo@flow.invalid', GIT_COMMITTER_NAME: 'Flow',
    GIT_COMMITTER_EMAIL: 'demo@flow.invalid', GIT_CEILING_DIRECTORIES: dirname(cwd),
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z', LC_ALL: 'C',
    ...(windows && { SystemRoot: process.env.SystemRoot }), PATH: windows ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
  };
  const result = await runGit('git', ['-c', 'core.hooksPath=' + empty, '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...args],
  { cwd, env, timeout: 15_000, encoding: 'utf8', maxBuffer: 131072, windowsHide: true });
  return result.stdout.trim();
}
type Files = Readonly<Record<string, string>>;
type Input = { home: string; workspace: WorkspaceLocation; item: RepositoryRecord; files: Files;
  store: Storage['repos']; check: () => boolean };

function roots(home: string, workspace: WorkspaceLocation) {
  const root = join(realpathSync(home), workspaceLocation.parse(workspace));
  const repos = join(root, 'repos'), trees = join(root, 'worktrees');
  identity(root); identity(repos); identity(trees);
  return { root, repos, trees };
}
function pathFor(repos: string, item: RepositoryRecord) {
  return join(repos, (item.source === 'local' ? 'source-' : '') + item.id);
}
function safeFiles(files: Files, path: string, init = false) {
  for (const [file, expected] of Object.entries(files)) {
    if (!/^(?:src\/[A-Za-z]+\.ts|\.flow\/memory\.md)$/.test(file) || expected.length > 16_384) throw new Error('Unsafe example');
    const target = join(path, file);
    if (init && !present(dirname(target))) mkdirSync(dirname(target), { mode: 0o700 });
    identity(dirname(target));
    if (init) writeFileSync(target, expected, { flag: 'wx', mode: 0o600 });
    if (regular(target).toString() !== expected) throw new Error('Wrong checkout content');
  }
}
// A recording update invalidates archived excerpts even if the old .git
// directory is still intact. Never display newer file text under its commit.
function projectDigest(input: Input, root: string, destination = root) {
  return hash(JSON.stringify([treeDigest(join(root, '.git'), join(destination, '.git')), input.files]));
}
function gate(input: Input) {
  const { item, workspace, home } = input;
  repositoryRecord.parse(item);
  if (item.perimeter || !item.enabled || !['main', 'develop'].includes(item.defaultBranch) || !input.check())
    throw new Error('Repository unavailable');
  return roots(home, workspace);
}
export function verifiedProject(input: Input, source = input.item.source) {
  const { repos } = gate(input);
  const { item, store, workspace } = input;
  const root = pathFor(repos, { ...item, source });
  const binding = store.binding(item.id, workspace, source);
  if (!binding || binding.pending || identity(root) !== binding.identity || projectDigest(input, root) !== binding.metadata)
    throw new Error('Unrecognized Git checkout');
  // Ignore dirty files for questions, but never traverse links (even within .flow).
  for (const path of Object.keys(input.files)) {
    identity(dirname(join(root, path)));
    const file = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('Untrusted local edits');
  }
  return { root, binding };
}
async function prepare(input: Input, slot: string, source: RepositoryBinding['source']) {
  const { repos } = gate(input);
  const { store, item, files, workspace } = input;
  const root = pathFor(repos, { ...item, source });
  const existing = store.binding(item.id, workspace, source);
  function complete(stage: string, binding: RepositoryBinding) {
    gate(input);
    if (!present(root)) {
      if (identity(stage, root) !== binding.identity || projectDigest(input, stage, root) !== binding.metadata)
        throw new Error('Changed project seed');
      renameSync(stage, root);
    }
    if (identity(root) !== binding.identity || projectDigest(input, root) !== binding.metadata)
      throw new Error('Changed project binding');
    store.bind({ id: item.id, source, workspace, identity: binding.identity, metadata: binding.metadata, commit: binding.commit });
    return verifiedProject(input, source);
  }
  if (existing?.pending) {
    const seed = join(dirname(slot), 'project-' + existing.pending, 'seed-' + source);
    return complete(seed, existing);
  }
  if (existing) return verifiedProject(input, source);
  if (present(root)) throw new Error('Occupied project path');
  const stage = join(slot, 'seed-' + source);
  if (source === 'local') {
    mkdirSync(stage, { mode: 0o700 });
    await git(stage, 'init', '-q', '--initial-branch=main', '.');
    safeFiles(files, stage, true);
    await git(stage, 'add', '--', ...Object.keys(files));
    await git(stage, 'commit', '-q', '--no-gpg-sign', '-m', 'Add training example');
    await git(stage, 'branch', 'develop', 'HEAD');
  } else {
    const base = await prepare(input, slot, 'local');
    await git(slot, 'clone', '-q', '--local', '--no-hardlinks', '--', base.root, stage);
    verifiedProject(input, 'local');
    await git(stage, 'branch', 'develop', 'origin/develop');
  }
  const commit = repositoryCommit.parse(await git(stage, 'rev-parse', 'HEAD'));
  if ((await git(stage, 'rev-parse', item.defaultBranch)) !== commit) throw new Error('Unexpected branch');
  safeFiles(files, stage);
  if (gate(input).repos !== repos || present(root)) throw new Error('Checkout changed');
  const binding = { id: item.id, workspace, source, commit, identity: identity(stage, root),
    metadata: projectDigest(input, stage, root) };
  store.beginBinding(binding, basename(slot).slice('project-'.length));
  return complete(stage, binding);
}
const building = new Map<string, Promise<unknown>>();
function ensure(input: Input, slot: string) {
  const key = join(gate(input).repos, input.item.id);
  const previous = building.get(key);
  const job = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() => prepare(input, slot, input.item.source));
  building.set(key, job);
  return job.finally(() => { if (building.get(key) === job) building.delete(key); });
}

export function clearProjectSlot(home: string, workspace: WorkspaceLocation, run: string, expected: string) {
  const folder = join(roots(home, workspace).trees, 'project-' + runId.parse(run));
  if (!present(folder)) return true;
  // A slot directory can be intact while its tree has been replaced.
  // Cleanup requires a match for every directory and every file.
  try { if (treeDigest(folder) !== expected) return false; }
  catch { return false; }
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  return true;
}
export async function openProjectSlot(input: Input & { inspect(slot: RepositorySlot): string }) {
  const { home, workspace, item, store } = input;
  const { trees } = gate(input);
  const run = randomUUID();
  const folder = join(trees, 'project-' + run);
  mkdirSync(folder, { mode: 0o700 });
  const initial = identity(folder);
  let expected = treeDigest(folder);
  let closed = false;
  function seal() {
    if (identity(folder) !== initial) throw new Error('Changed slot');
    const next = treeDigest(folder);
    store.seal(run, expected, next);
    expected = next;
    return next;
  }
  function close() {
    if (closed) return;
    if (clearProjectSlot(home, workspace, run, expected)) store.release(run);
    closed = true;
  }
  try {
    store.reserve(run, workspace, expected);
    const { root, binding } = await ensure(input, folder);
    function current() {
      if (closed || identity(folder) !== initial || verifiedProject(input).binding.commit !== binding.commit)
        throw new Error('Expired project slot');
    }
    current();
    const admin = join(folder, 'admin'), tree = join(folder, 'tree');
    await git(folder, 'clone', '-q', '--no-hardlinks', '--local', '--no-checkout', '--', root, admin);
    if (readdirSync(folder).join() !== 'admin' || readdirSync(admin).join() !== '.git') throw new Error('Unexpected clone');
    seal();
    current();
    if (await git(admin, 'rev-parse', 'origin/' + item.defaultBranch) !== binding.commit) throw new Error('Changed branch tip');
    await git(admin, 'worktree', 'add', '--quiet', '--detach', tree, binding.commit);
    safeFiles(input.files, tree);
    if (readdirSync(folder).sort().join() !== 'admin,tree') throw new Error('Unknown slot content');
    const slot = repositorySlot.parse({ id: item.id, revision: item.revision, run, workspace,
      commit: binding.commit, identity: identity(tree) });
    if (input.inspect(slot) !== tree) throw new Error('Unexpected slot');
    const check = seal();
    current();
    function verify() {
      current();
      if (treeDigest(folder) !== check) throw new Error('Read-only project changed');
    }
    return { tree, slot, verify, close };
  } catch (error) { close(); throw error; }
}
