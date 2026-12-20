import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { repositoryBranch, repositoryRecord, runId, workspaceLocation, type RepositoryRecord, type WorkspaceLocation } from '@flow/shared';

const run = promisify(execFile);

export interface CompanyRepoOptions {
  home: string;
  workspace: WorkspaceLocation;
  item: RepositoryRecord;
  /** The value of the Authorization header for the GitLab origin, read from the keychain per call. */
  authorization: () => Promise<string>;
  /** A company CA in PEM form, when the connection names one. */
  ca?: string;
  timeoutMs?: number;
  /** Tests only: clone a local bare repository over file:// instead of the HTTPS remote. */
  transport?: { file: string };
}
export class CompanyRepoError extends Error {
  constructor(readonly reason: 'occupied' | 'remote' | 'git' | 'diff' | 'closed') { super(reason); }
}

const maxDiff = 262_144;
const present = async (path: string) => !!await lstat(path).catch(() => undefined);
async function folder(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || await realpath(path) !== path) throw new CompanyRepoError('occupied');
  return path;
}

/**
 * S6-17.3d1: a company repository for a run. Git runs without the user's Git config, hooks,
 * credential helpers or redirects. The token goes to git through the environment as a header
 * scoped to the GitLab origin: it never lands in .git/config, the remote URL or the arguments.
 */
function gitFor(options: CompanyRepoOptions, ca?: string) {
  const { item, transport } = options;
  const remote = new URL(transport ? 'file://' + transport.file : item.remote);
  const scope = transport ? undefined : remote.origin + '/';
  return async function git(cwd: string, args: string[], network = false) {
    const config: Array<[string, string]> = [['credential.helper', ''], ['http.followRedirects', 'false']];
    if (network && scope) config.push(['http.' + scope + '.extraHeader', 'Authorization: ' + await options.authorization()]);
    if (network && ca) config.push(['http.sslCAInfo', ca]);
    const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const env: NodeJS.ProcessEnv = {
      HOME: cwd, XDG_CONFIG_HOME: cwd, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_ALLOW_PROTOCOL: transport ? 'file' : 'https', GIT_TEMPLATE_DIR: '', LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Поток', GIT_AUTHOR_EMAIL: 'flow-agent@noreply.invalid',
      GIT_COMMITTER_NAME: 'Поток', GIT_COMMITTER_EMAIL: 'flow-agent@noreply.invalid',
      PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      GIT_CONFIG_COUNT: String(config.length),
      ...Object.fromEntries(config.flatMap(([key, value], i) => [['GIT_CONFIG_KEY_' + i, key], ['GIT_CONFIG_VALUE_' + i, value]])),
    };
    try {
      const { stdout } = await run('git', ['-c', 'core.hooksPath=' + empty, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
        '-c', 'submodule.recurse=false', ...args], { cwd, env, timeout: options.timeoutMs ?? 300_000, encoding: 'utf8', maxBuffer: maxDiff * 2, windowsHide: true });
      return stdout;
    } catch { throw new CompanyRepoError('git'); }
  };
}

const locks = new Map<string, Promise<unknown>>();
function serial<T>(key: string, job: () => Promise<T>) {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(job);
  locks.set(key, next);
  return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
}

async function paths(options: CompanyRepoOptions) {
  const item = repositoryRecord.parse(options.item);
  if (item.source !== 'clone' || !item.remote.startsWith('https://')) throw new CompanyRepoError('remote');
  const root = await folder(join(await realpath(options.home), workspaceLocation.parse(options.workspace)));
  const repos = await folder(join(root, 'repos'));
  const trees = await folder(join(root, 'worktrees'));
  const ca = options.ca ? join(await folder(join(root, 'ca')), item.id + '.pem') : undefined;
  if (ca) await writeFile(ca, options.ca!, { mode: 0o600 });
  return { item, repos, trees, repo: join(repos, item.id), ca };
}

/** Clone the default branch once, then fetch it before every run. */
export function companyCheckout(options: CompanyRepoOptions) {
  return serial(options.item.id, async () => {
    const { item, repos, repo, ca } = await paths(options);
    const git = gitFor(options, ca);
    const branch = repositoryBranch.parse(item.defaultBranch);
    const url = options.transport ? 'file://' + options.transport.file : item.remote;
    if (!await present(repo)) {
      const stage = join(repos, '.clone-' + randomUUID());
      try {
        await git(repos, ['clone', '--quiet', '--no-tags', '--single-branch', '--branch', branch, '--', url, stage], true);
        await git(stage, ['remote', 'set-url', 'origin', item.remote]);
        await rename(stage, repo);
      } finally { await rm(stage, { recursive: true, force: true }); }
    } else {
      if (await realpath(repo) !== repo || (await git(repo, ['config', '--get', 'remote.origin.url'])).trim() !== item.remote)
        throw new CompanyRepoError('occupied');
      await git(repo, ['fetch', '--quiet', '--no-tags', '--', url, '+refs/heads/' + branch + ':refs/remotes/origin/' + branch], true);
    }
    const commit = (await git(repo, ['rev-parse', 'refs/remotes/origin/' + branch])).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new CompanyRepoError('git');
    return { repo, commit };
  });
}

/** A worktree of its own for a run, on branch flow/fix-<run> from the fetched default branch. */
export async function companyWorktree(options: CompanyRepoOptions & { run: string }) {
  const id = runId.parse(options.run);
  const { repo, commit: base } = await companyCheckout(options);
  const { trees, ca } = await paths(options);
  const git = gitFor(options, ca);
  const path = join(trees, id);
  const branch = 'flow/fix-' + id;
  if (await present(path)) throw new CompanyRepoError('occupied');
  await serial(options.item.id, () => git(repo, ['worktree', 'add', '-q', '-b', branch, path, base]));
  let closed = false;
  async function check() {
    if (closed) throw new CompanyRepoError('closed');
    if (await realpath(path) !== path || (await git(path, ['symbolic-ref', '--short', 'HEAD'])).trim() !== branch)
      throw new CompanyRepoError('git');
  }
  /** Every change in the worktree against the base commit, new files included. */
  async function diff() {
    await check();
    await git(path, ['add', '--all']);
    const text = await git(path, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, '--']);
    if (text.length > maxDiff) throw new CompanyRepoError('diff');
    return text;
  }
  return {
    path, branch, base,
    diff,
    async verifyDiff(expected: string) {
      if (!expected || await diff() !== expected) throw new CompanyRepoError('diff');
    },
    /** Commit exactly the approved diff. Pushing it is S6-17.4. */
    async commit(approved: string, message: string) {
      if (await diff() !== approved || !approved) throw new CompanyRepoError('diff');
      await git(path, ['commit', '--quiet', '--no-gpg-sign', '--no-verify', '-m', message.slice(0, 500)]);
      const revision = (await git(path, ['rev-parse', 'HEAD'])).trim();
      if ((await git(path, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, revision, '--'])) !== approved)
        throw new CompanyRepoError('diff');
      return revision;
    },
    async close() {
      if (closed) return;
      closed = true;
      await serial(options.item.id, async () => {
        await git(repo, ['worktree', 'remove', '--force', path]).catch(() => rm(path, { recursive: true, force: true }));
        await git(repo, ['worktree', 'prune']).catch(() => {});
        await git(repo, ['branch', '-D', branch]).catch(() => {});
      });
    },
  };
}
export type CompanyWorktree = Awaited<ReturnType<typeof companyWorktree>>;

/** Remove the worktree and branch a crashed run left behind (S6-17.3d2). */
export async function removeRunWorktree(options: Omit<CompanyRepoOptions, 'authorization'> & { run: string }) {
  const id = runId.parse(options.run);
  const { repo, trees } = await paths({ ...options, ca: undefined, authorization: async () => '' });
  const git = gitFor({ ...options, authorization: async () => '' });
  const path = join(trees, id);
  await serial(options.item.id, async () => {
    if (await present(repo)) {
      await git(repo, ['worktree', 'remove', '--force', path]).catch(() => {});
      await git(repo, ['worktree', 'prune']).catch(() => {});
      await git(repo, ['branch', '-D', 'flow/fix-' + id]).catch(() => {});
    }
    await rm(path, { recursive: true, force: true });
  });
}
