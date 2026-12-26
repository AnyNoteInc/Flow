import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deliveryBranch, fileActions, gitRevision, repositoryBranch, repositoryRecord, runId, workspaceLocation, type FileAction, type RepositoryRecord, type WorkspaceLocation } from '@flow/shared';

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
  constructor(readonly reason: 'occupied' | 'remote' | 'git' | 'diff' | 'files' | 'closed') { super(reason); }
}

const maxDiff = 262_144;
/** The checkout an approved launch runs from, next to the run's worktree. */
const checkSuffix = '-check';
/** Where the run's agent and tests keep temporary files: nothing outside the sandbox reads it. */
const tempSuffix = '-tmp';
/** Files that cannot be read as text anyway. Any other binary change is refused: the person could not check it. */
const assets = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|pdf|mp3|mp4|webm|ogg|wav)$/i;
/**
 * S6-15: attributes of the clone itself outrank every .gitattributes in a worktree. Without this an agent
 * could store a file in another encoding, so that the diff shows something else than what is checked out,
 * or call text binary.
 */
const attributes = '* !working-tree-encoding !ident !diff !filter\n';
const maxFile = 6 * 1024 * 1024;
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
function gitFor(options: CompanyRepoOptions, { quiet, ca, tree }: { quiet: string; ca?: string; tree?: { dir: string; path: string } }) {
  const { item, transport } = options;
  const remote = new URL(transport ? 'file://' + transport.file : item.remote);
  const scope = transport ? undefined : remote.origin + '/';
  async function output(cwd: string, args: string[], network: boolean, encoding: 'utf8' | 'base64', maxBuffer: number) {
    const config: Array<[string, string]> = [['credential.helper', ''], ['http.followRedirects', 'false']];
    if (network && scope) config.push(['http.' + scope + '.extraHeader', 'Authorization: ' + await options.authorization()]);
    if (network && ca) config.push(['http.sslCAInfo', ca]);
    const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const env: NodeJS.ProcessEnv = {
      // S6-15: nothing an agent can write may configure git. An empty folder stands for the home, so files
      // named git/ignore or git/attributes in a worktree hide nothing from the diff. The worktree's own
      // git folder is named outright, so a replaced .git file in it is never read.
      HOME: quiet, XDG_CONFIG_HOME: quiet, GIT_ATTR_NOSYSTEM: '1', ...(tree && { GIT_DIR: tree.dir, GIT_WORK_TREE: tree.path }),
      GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_ALLOW_PROTOCOL: transport ? 'file' : 'https', GIT_TEMPLATE_DIR: '', LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Поток', GIT_AUTHOR_EMAIL: 'flow-agent@noreply.invalid',
      GIT_COMMITTER_NAME: 'Поток', GIT_COMMITTER_EMAIL: 'flow-agent@noreply.invalid',
      PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
      GIT_CONFIG_COUNT: String(config.length),
      ...Object.fromEntries(config.flatMap(([key, value], i) => [['GIT_CONFIG_KEY_' + i, key], ['GIT_CONFIG_VALUE_' + i, value]])),
    };
    try {
      const { stdout } = await run('git', ['-c', 'core.hooksPath=' + empty, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'core.quotePath=false',
        '-c', 'core.excludesFile=' + empty, '-c', 'core.attributesFile=' + empty, '-c', 'submodule.recurse=false', ...args], { cwd, env, timeout: options.timeoutMs ?? 300_000, encoding: 'buffer', maxBuffer, windowsHide: true });
      return stdout.toString(encoding);
    } catch { throw new CompanyRepoError('git'); }
  }
  return Object.assign((cwd: string, args: string[], network = false) => output(cwd, args, network, 'utf8', maxDiff * 2), {
    /** A stored file, byte for byte. */
    blob: (cwd: string, id: string) => output(cwd, ['cat-file', 'blob', id], false, 'base64', maxFile),
  });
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
  // Always empty: git reads its user settings from here. Runs share it, so it is never deleted.
  const quiet = await folder(join(root, 'git-home'));
  for (const name of await readdir(quiet)) await rm(join(quiet, name), { recursive: true, force: true });
  return { item, repos, trees, repo: join(repos, item.id), ca, quiet };
}

/** Clone the default branch once, then fetch it before every run. */
export function companyCheckout(options: CompanyRepoOptions) {
  return serial(options.item.id, async () => {
    const { item, repos, repo, ca, quiet } = await paths(options);
    const git = gitFor(options, { ca, quiet });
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
    await folder(join(repo, '.git', 'info'));
    await writeFile(join(repo, '.git', 'info', 'attributes'), attributes);
    const commit = (await git(repo, ['rev-parse', 'refs/remotes/origin/' + branch])).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new CompanyRepoError('git');
    return { repo, commit };
  });
}

/** A worktree of its own for a run, on branch flow/fix-<run> from the fetched default branch. */
export async function companyWorktree(options: CompanyRepoOptions & { run: string }) {
  const id = runId.parse(options.run);
  const { repo, commit: base } = await companyCheckout(options);
  const { trees, ca, quiet } = await paths(options);
  const path = join(trees, id), copy = join(trees, id + checkSuffix), temp = join(trees, id + tempSuffix);
  const branch = 'flow/fix-' + id;
  const plain = gitFor(options, { ca, quiet });
  const at = (place: string, name: string) => gitFor(options, { ca, quiet, tree: { path: place, dir: join(repo, '.git', 'worktrees', name) } });
  const own = at(path, id);
  const git = Object.assign((cwd: string, args: string[], network = false) => (cwd === path ? own : plain)(cwd, args, network), { blob: own.blob });
  if (await present(path)) throw new CompanyRepoError('occupied');
  await serial(options.item.id, () => git(repo, ['worktree', 'add', '-q', '-b', branch, path, base]));
  await rm(temp, { recursive: true, force: true });
  await folder(temp);
  let closed = false;
  /** Folders that git holds as a commit of another repository. */
  const nested = async () => (await git(path, ['ls-files', '--stage', '-z'])).split('\0')
    .filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1));
  const known = await nested();
  async function check() {
    if (closed) throw new CompanyRepoError('closed');
    if (await realpath(path) !== path || (await git(path, ['symbolic-ref', '--short', 'HEAD'])).trim() !== branch)
      throw new CompanyRepoError('git');
  }
  /** Every change in the worktree against the base commit, new files included. */
  async function diff() {
    await check();
    // S6-15: git runs `status` inside a repository nested in the worktree, with that repository's own
    // settings, and those may name a program. The submodules of the base are left alone, and a new nested
    // repository is refused before git looks at it a second time. `add` has staged it already: it leaves the index, so
    // that a plain `git status` in the worktree later does not go into it either.
    const foreign = async () => {
      const added = (await nested()).filter(name => !known.includes(name));
      if (!added.length) return;
      await git(path, ['reset', '-q', '--', ...added.map(name => ':(literal)' + name)]).catch(() => undefined);
      throw new CompanyRepoError('files');
    };
    await foreign();
    await git(path, ['add', '--all', '--', '.', ...known.map(name => ':(exclude,literal)' + name)]);
    await foreign();
    const text = await git(path, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, '--']);
    if (text.length > maxDiff) throw new CompanyRepoError('diff');
    return text;
  }
  /**
   * The staged change as the files of GitLab's Commits API (S6-17.4). Links, submodules and names git
   * has to quote cannot travel this way, so such a change is refused before anyone reviews it. A process
   * the tests left behind may still write here, so what is read is the very state that was compared with
   * the approved change: it is staged once, out of the agent's reach (S6-15).
   */
  async function actions(approved?: string): Promise<FileAction[]> {
    const staged = await diff();
    if (approved !== undefined && staged !== approved) throw new CompanyRepoError('diff');
    // A binary patch is unreadable for the reviewer and the person: one zero byte would hide a line of code.
    const counted = (await git(path, ['diff', '--cached', '--numstat', '--no-renames', '--no-ext-diff', '-z', base, '--'])).split('\0');
    const unread = new Set(counted.filter(line => line.startsWith('-\t-\t')).map(line => line.slice(4)));
    const row = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([AMDT])$/;
    const fields = (await git(path, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '--no-ext-diff', '-z', base, '--'])).split('\0');
    const list: FileAction[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [, before, after, blob, status] = row.exec(fields[index]!) ?? [], name = fields[index + 1]!;
      const regular = (mode?: string) => mode === '100644' || mode === '100755';
      if (!status || (status !== 'A' && !regular(before)) || (status !== 'D' && !regular(after))) throw new CompanyRepoError('files');
      if (unread.has(name) && status !== 'D' && !assets.test(name)) throw new CompanyRepoError('files');
      if (status === 'D') { list.push({ action: 'delete', file_path: name }); continue; }
      list.push({ action: status === 'A' ? 'create' : 'update', file_path: name, content: await git.blob(path, blob!), encoding: 'base64' });
      if (after !== (status === 'A' ? '100644' : before)) list.push({ action: 'chmod', file_path: name, execute_filemode: after === '100755' });
    }
    const checked = fileActions.safeParse(list);
    if (!checked.success) throw new CompanyRepoError('files');
    return checked.data;
  }
  return {
    path, branch, base, temp,
    diff, actions,
    /**
     * What GitLab made of the approved files: the commit of the branch must stand on the run's base and
     * hold exactly the approved tree. Checked before a merge request is opened.
     */
    async confirm(approved: string, sha: string) {
      if (!approved || await diff() !== approved) throw new CompanyRepoError('diff');
      const url = options.transport ? 'file://' + options.transport.file : options.item.remote;
      const local = 'refs/flow/delivered-' + id;
      return serial(options.item.id, async () => {
        try {
          await git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', url,
            '+refs/heads/' + deliveryBranch.parse(branch) + ':' + local], true);
          const [commit, tree, ...parents] = (await git(repo, ['log', '-1', '--format=%H %T %P', local])).trim().split(' ');
          if (commit !== gitRevision.parse(sha) || parents.length !== 1 || parents[0] !== base ||
              tree !== (await git(path, ['write-tree'])).trim()) throw new CompanyRepoError('diff');
        } finally { await git(repo, ['update-ref', '-d', local]).catch(() => {}); }
      });
    },
    async verifyDiff(expected: string) {
      if (!expected || await diff() !== expected) throw new CompanyRepoError('diff');
    },
    /**
     * S6-15: the approved files in a new checkout, for the launch the person allowed. What the agent or a
     * test left in the worktree outside the diff, such as a changed node_modules, is not in it.
     */
    async approved(expected: string) {
      if (!expected || await diff() !== expected) throw new CompanyRepoError('diff');
      const tree = (await git(path, ['write-tree'])).trim();
      await serial(options.item.id, async () => {
        await rm(copy, { recursive: true, force: true });
        await git(repo, ['worktree', 'prune']);
        await git(repo, ['worktree', 'add', '-q', '--no-checkout', '--detach', copy, base]);
        const clean = at(copy, id + checkSuffix);
        await clean(copy, ['read-tree', '--reset', '-u', tree]);
        if ((await clean(copy, ['write-tree'])).trim() !== tree) throw new CompanyRepoError('diff');
      });
      return copy;
    },
    async close() {
      if (closed) return;
      closed = true;
      await serial(options.item.id, async () => {
        await git(repo, ['worktree', 'remove', '--force', path]).catch(() => rm(path, { recursive: true, force: true }));
        for (const folder of [copy, temp]) await rm(folder, { recursive: true, force: true });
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
  const { repo, trees, quiet } = await paths({ ...options, ca: undefined, authorization: async () => '' });
  const git = gitFor({ ...options, authorization: async () => '' }, { quiet });
  const path = join(trees, id);
  await serial(options.item.id, async () => {
    for (const suffix of [checkSuffix, tempSuffix]) await rm(path + suffix, { recursive: true, force: true });
    if (await present(repo)) {
      await git(repo, ['worktree', 'remove', '--force', path]).catch(() => {});
      await git(repo, ['worktree', 'prune']).catch(() => {});
      await git(repo, ['branch', '-D', 'flow/fix-' + id]).catch(() => {});
    }
    await rm(path, { recursive: true, force: true });
  });
}
