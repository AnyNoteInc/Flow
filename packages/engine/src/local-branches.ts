import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  localAuthor, localBranchId, localCommitId, maxEditedFile, repositoryBranch,
  type BranchEntry, type BranchFile, type BranchListing, type BranchSave, type ChangedFile, type LocalAuthor,
} from '@flow/shared';
import { workingChanges, type WorkingCopy } from './changes.js';
import { emptyTrees, findGit, gitFor, personRepository, quoted, remoteHost, remotesOf, shownRemote, type Git } from './local-repos.js';

// S7-11: Flow's own clone of a repository of the person's folder, and a working copy of each branch in it. Git reads
// the person's repository only in its sandbox (S7-10), to write a bundle into the clone; every other command runs on the
// clone, which Flow made and whose settings name no program. The person's folder is never written.

const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);

export interface BranchHome {
  /** The real path of Flow's folder. */
  flow: string;
  /** The real path of its working folder: `workspace` or `workspace-alt`. */
  workspace: string;
  /** An empty folder git takes for its home. */
  quiet: string;
}
export const localClone = (home: BranchHome, repository: string) => join(home.workspace, 'repos', 'local-' + localBranchId.parse(repository));
export const branchWorktree = (home: BranchHome, branch: string) => join(home.workspace, 'worktrees', localBranchId.parse(branch));

async function program() {
  return process.platform === 'darwin' ? await findGit() : 'git';
}
/** git on Flow's clone: no settings of the person, no hooks, no links checked out as links. */
async function own(home: BranchHome, path: string, dir: string, env?: NodeJS.ProcessEnv, timeout = 60_000): Promise<Git> {
  const git = await program();
  if (!git) throw new Error('No git');
  const format = (await gitFor(path, dir, home.quiet, { program: git })(['rev-parse', '--show-object-format'])).text.trim();
  const tree = emptyTrees[format];
  if (!tree) throw new Error('Unusual repository');
  return gitFor(path, dir, home.quiet, { program: git }, ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false', '-c', 'user.useConfigOnly=false'], tree, { env: { GIT_CEILING_DIRECTORIES: dirname(path), ...env }, timeout });
}
async function plainFolder(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return !!info?.isDirectory() && await realpath(path).catch(() => '') === path;
}

/** The person's repository and Flow's clone of it, up to date with every branch of the person's one. */
export async function syncClone(home: BranchHome, root: string, place: string, repository: string, local = false) {
  const clone = localClone(home, repository);
  for (const folder of [join(home.workspace, 'repos'), join(home.workspace, 'worktrees')]) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!inside(clone, home.flow)) throw new Error('Unexpected clone');
  const fresh = !await plainFolder(clone);
  const target = fresh ? join(home.workspace, 'repos', `.local-${repository}-${randomUUID()}`) : clone;
  const person = await personRepository(root, place, home.quiet, home.flow, [join(target, '.git')]);
  if (!person.ok) return { ok: false as const, reason: person.reason };
  try {
    if (fresh) {
      await mkdir(join(target, '.git'), { recursive: true, mode: 0o700 });
      const git = await program();
      if (!git) return { ok: false as const, reason: 'git' as const };
      await gitFor(target, join(target, '.git'), home.quiet, { program: git })(['init', '-q', '--object-format=' + person.settings.format, '-b', 'flow-unused']);
      // Links of the repository come out as plain files with the link in them: nothing in a working copy leads elsewhere.
      // In the clone's own settings, so that every git that looks at a working copy (the changes, the terminal) agrees.
      const init = gitFor(target, join(target, '.git'), home.quiet, { program: git });
      for (const [key, value] of [['core.symlinks', 'false'], ['core.autocrlf', 'false'], ['gc.auto', '0']]) await init(['config', key!, value!]);
      await writeFile(join(target, '.git', 'info', 'attributes'), '* !working-tree-encoding !ident !diff !filter !merge\n', { mode: 0o600 });
    }
    const git = await own(home, target, join(target, '.git'));
    // What the clone has already: the bundle carries only what is new.
    const heads = new Map((await person.git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads'], 1_048_576)).text.split('\n')
      .flatMap(line => { const [id, name] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)];
        return commit.test(id) && repositoryBranch.safeParse(name).success ? [[name, id] as const] : []; }));
    // What the clone has already: the bundle carries only what is new, and nothing when nothing is.
    const known = new Set((await git(['for-each-ref', '--format=%(objectname)', 'refs/remotes/local'])).text.split('\n').filter(line => commit.test(line)));
    const bundle = join(target, '.git', 'flow-sync.bundle');
    const write = (not: string[]) => person.slow(['bundle', 'create', bundle, ...[...heads.keys()].map(name => 'refs/heads/' + name),
      ...not.length ? ['--not', ...not] : []], 262_144);
    let written = false;
    if (heads.size && [...heads.values()].some(id => !known.has(id))) {
      // A commit the clone knows may be gone from the person's repository: then everything comes again.
      // Only a refusal of git brings the full bundle; one that ran out of time would only run out again.
      written = await write([...known]).then(() => true, (error: Error) => {
        if (error.message === 'git timed out') throw error;
        return write([]).then(() => true);
      });
    }
    if (written) {
      await (await own(home, target, join(target, '.git'), { GIT_ALLOW_PROTOCOL: 'file' }, 300_000))(['-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags',
        '--no-write-fetch-head', '--no-recurse-submodules', bundle, ...[...heads.keys()].map(name => `+refs/heads/${name}:refs/remotes/local/${name}`)]);
    }
    await rm(bundle, { force: true });
    // Branches gone from the person's repository, or moved to a commit the clone had: the refs follow.
    const ours = (await git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/local'])).text.split('\n').filter(Boolean);
    for (const line of ours) {
      const [id, name] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)];
      const wanted = heads.get(name);
      if (!wanted) await git(['update-ref', '-d', 'refs/remotes/local/' + name]);
      else if (wanted !== id) await git(['update-ref', 'refs/remotes/local/' + name, wanted]);
    }
    for (const [name, id] of heads) if (!ours.some(line => line.endsWith(' ' + name))) await git(['update-ref', 'refs/remotes/local/' + name, id]).catch(() => undefined);
    if (fresh) await rename(target, clone);
    return { ok: true as const, clone, bases: [...heads.keys()].sort().slice(0, 500), remote: pushTarget(person.settings.values, local),
      author: authorOf(person.settings.values) };
  } catch {
    if (fresh) await rm(target, { recursive: true, force: true });
    return { ok: false as const, reason: 'git' as const };
  } finally {
    if (!fresh) await rm(join(target, '.git', 'flow-sync.bundle'), { force: true });
  }
}

/** What the person's repository offers without a clone: its branches, where a push goes and whose name a commit takes. */
export async function personBranches(home: BranchHome, root: string, place: string, local = false) {
  const person = await personRepository(root, place, home.quiet, home.flow);
  if (!person.ok) return { ok: false as const, reason: person.reason };
  try {
    const bases = (await person.git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], 1_048_576)).text.split('\n')
      .filter(name => repositoryBranch.safeParse(name).success).sort().slice(0, 500);
    return { ok: true as const, bases, remote: pushTarget(person.settings.values, local), author: authorOf(person.settings.values) };
  } catch { return { ok: false as const, reason: 'git' as const }; }
}

/**
 * Where a push goes: the push address of origin (or of the first remote), only https or ssh. `shown` always names
 * the host the commit goes to; an address that does not show even that is no target. `digest` stands for the exact
 * address, which may hold a sign-in: a card keeps only it, and an approval checks the address did not change.
 */
export function pushTarget(values: ReadonlyMap<string, string>, local = false) {
  for (const { key, url } of remotesOf(values)) {
    const name = key.slice('remote.'.length, -'.url'.length);
    const address = values.get(`remote.${name}.pushurl`) ?? url;
    if (!pushable(address) && !(local && /^file:\/\/\//.test(address))) return undefined;
    const shown = shownRemote(address) ?? remoteHost(address);
    return shown ? { url: address, shown, digest: pushDigest(address) } : undefined;
  }
  return undefined;
}
export const pushDigest = (url: string) => createHash('sha256').update('flow-push-url\0' + url).digest('hex');
export function pushable(url: string) {
  if (url.length > 2048 || url.startsWith('-') || [...url].some(char => char.charCodeAt(0) <= 32)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      return (parsed.protocol === 'https:' || parsed.protocol === 'ssh:') && /^[a-z0-9.-]+$/i.test(parsed.hostname) && !parsed.hostname.startsWith('-');
    } catch { return false; }
  }
  // user@host:path, as ssh writes it.
  return /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:[^:]/.test(url) && !url.includes('::');
}
function authorOf(values: ReadonlyMap<string, string>): LocalAuthor | null {
  const author = localAuthor.safeParse({ name: values.get('user.name'), email: values.get('user.email') });
  return author.success ? author.data : null;
}
/** The person's own git name and e-mail, from their git settings, when the repository names none. */
export async function personAuthor(user: string, quiet: string): Promise<LocalAuthor | null> {
  const git = await program();
  if (!git) return null;
  const read = (key: string) => new Promise<string>(done => execFile(git, ['config', '--global', '--get', key],
    { cwd: quiet, env: { HOME: user, PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' }, timeout: 10_000, windowsHide: true },
    (error, stdout) => done(error ? '' : String(stdout).trim())));
  const author = localAuthor.safeParse({ name: await read('user.name'), email: await read('user.email') });
  return author.success ? author.data : null;
}

/** A working copy of a branch of Flow's clone, started from the person's branch `base`. */
export async function createBranch(home: BranchHome, repository: string, branch: string, name: string, base: string) {
  const clone = localClone(home, repository);
  const tree = branchWorktree(home, branch);
  if (!await plainFolder(clone) || await lstat(tree).catch(() => undefined)) return { ok: false as const, reason: 'git' as const };
  const git = await own(home, clone, join(clone, '.git'));
  if ((await git(['rev-parse', '-q', '--verify', `refs/remotes/local/${repositoryBranch.parse(base)}^{commit}`])).code !== 0)
    return { ok: false as const, reason: 'base' as const };
  if ((await git(['rev-parse', '-q', '--verify', 'refs/heads/' + repositoryBranch.parse(name)])).code === 0) return { ok: false as const, reason: 'exists' as const };
  try {
    if ((await git(['worktree', 'add', '-q', '--no-track', '-b', name, tree, 'refs/remotes/local/' + base])).code !== 0) throw new Error('git');
    // The temporary folder of a chat session in the branch: its tools write there, not in shared folders (code-access.ts).
    await mkdir(tree + '-tmp', { mode: 0o700 });
    return { ok: true as const, copy: await branchCopy(home, repository, branch) };
  } catch {
    await git(['worktree', 'remove', '--force', tree]).catch(() => undefined);
    await git(['worktree', 'prune']).catch(() => undefined);
    await git(['branch', '-D', repositoryBranch.parse(name)]).catch(() => undefined);
    return { ok: false as const, reason: 'git' as const };
  }
}

/** The working copy of the branch, when Flow's clone still has it registered; its own `.git` file is not read. */
export async function branchCopy(home: BranchHome, repository: string, branch: string): Promise<WorkingCopy | undefined> {
  const [clone, path] = [localClone(home, repository), branchWorktree(home, branch)];
  const dir = join(clone, '.git', 'worktrees', localBranchId.parse(branch));
  if (!await plainFolder(path) || !await plainFolder(dir)) return undefined;
  const back = await small(join(dir, 'gitdir'));
  return back?.trim() === join(path, '.git') ? { path, dir, quiet: home.quiet } : undefined;
}
async function small(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    return info.isFile() && info.size <= 8192 ? (await file.readFile()).toString('utf8') : undefined;
  } finally { await file.close(); }
}

/** Where the branch is: its last commit, how far it went from its base and how much is not committed. */
export async function branchState(home: BranchHome, copy: WorkingCopy, base: string) {
  const git = await own(home, copy.path, copy.dir);
  const head = (await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).text.trim();
  const ahead = Number((await git(['rev-list', '--count', `refs/remotes/local/${repositoryBranch.parse(base)}..HEAD`]).catch(() => ({ text: '0' }))).text.trim()) || 0;
  const changes = await workingChanges(copy).catch(() => ({ files: [], truncated: false }));
  return { head: commit.test(head) ? head : null, ahead, changes: changes.files.filter(file => !file.nested).length };
}

/** Commits everything changed in the working copy under the person's name. */
export async function commitBranch(home: BranchHome, copy: WorkingCopy, message: string, author: LocalAuthor) {
  const signer = localAuthor.parse(author);
  const git = await own(home, copy.path, copy.dir, {
    GIT_AUTHOR_NAME: signer.name, GIT_AUTHOR_EMAIL: signer.email, GIT_COMMITTER_NAME: signer.name, GIT_COMMITTER_EMAIL: signer.email,
  });
  // A folder with its own .git, which the agent may have made, would be committed as a link to another repository.
  // Once tracked, every plain `git status` in the copy (the terminal's prompt) goes into it and runs what its settings
  // name. So `add` skips the ones git lists, and links it adds anyway (a repository in a new folder) leave the index.
  const nested = await nestedRepositories(git, copy.path);
  await git(['add', '-A', '--', '.', ...nested.map(path => ':(exclude,literal)' + path)]);
  let committed = false;
  try {
    const linked = await gitlinks(git);
    if (linked.length) {
      await git(['reset', '-q', '--', ...linked.map(path => ':(literal)' + path)]);
      if ((await gitlinks(git)).length) return { ok: false as const, reason: 'git' as const };
    }
    if ((await git(['diff', '--cached', '--quiet', '--no-ext-diff'])).code === 0) return { ok: false as const, reason: 'nothing' as const };
    const before = (await git(['rev-parse', '-q', '--verify', 'HEAD'])).text.trim();
    if ((await git(['commit', '-q', '--no-verify', '--no-gpg-sign', '--cleanup=strip', '-m', message])).code !== 0)
      return { ok: false as const, reason: 'git' as const };
    const head = (await git(['rev-parse', 'HEAD'])).text.trim();
    committed = commit.test(head) && head !== before;
    return committed ? { ok: true as const, head } : { ok: false as const, reason: 'git' as const };
  } finally {
    // Whatever stayed staged, a link among it, goes back to HEAD: the next plain `git status` must find nothing to follow.
    if (!committed) await git(['reset', '-q']).catch(() => undefined);
  }
}

/** Untracked folders of the copy that hold a repository of their own, as `git ls-files` names them (without the slash). */
async function nestedRepositories(git: Git, root: string) {
  const listed = (await git(['ls-files', '--others', '--exclude-standard', '--directory', '-z'], 4_194_304)).text.split('\0');
  const found: string[] = [];
  for (const entry of listed) {
    if (!entry.endsWith('/') || entry.length < 2) continue;
    const path = entry.slice(0, -1);
    if (await lstat(join(root, path, '.git')).then(() => true, () => false)) found.push(path);
  }
  return found;
}

/** Paths the index now records as a repository link (mode 160000) that HEAD does not have the same way. */
async function gitlinks(git: Git) {
  const raw = (await git(['diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', 'HEAD', '--'], 4_194_304)).text.split('\0');
  const found: string[] = [];
  for (let at = 0; at + 1 < raw.length; at += 2) {
    const [, , mode] = /^:(\d{6}) (\d{6}) /.exec(raw[at]!) ?? [];
    if (mode === '160000' && raw[at + 1]) found.push(raw[at + 1]!);
  }
  return found;
}

/** What a push of the branch would carry: its commits since the base and the files they change. */
export async function branchOutgoing(home: BranchHome, copy: WorkingCopy, base: string, head: string) {
  const git = await own(home, copy.path, copy.dir);
  const range = `refs/remotes/local/${repositoryBranch.parse(base)}..${localCommitId.parse(head)}`;
  const commits = (await git(['log', '--no-show-signature', '--no-mailmap', '-n', '50', '--format=%H%x00%s', range])).text.split('\n')
    .flatMap(line => { const [id, subject] = line.split('\0'); return id && commit.test(id) ? [{ id, subject: (subject ?? '').slice(0, 300) }] : []; });
  const files: ChangedFile[] = [];
  const listed = (await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z',
    `refs/remotes/local/${base}...${head}`], 4_194_304)).text.split('\0');
  const count = Number((await git(['rev-list', '--count', range])).text.trim());
  let changed = 0;
  for (let at = 0; at + 1 < listed.length; at += 2) {
    const [state, path] = [listed[at]!, listed[at + 1]!];
    if (!path) continue;
    changed++;
    if (files.length >= 500 || path.length > 4096) continue;
    files.push({ path, binary: false, status: state === 'A' ? 'added' : state === 'D' ? 'deleted' : state === 'T' ? 'typechange' : 'modified' });
  }
  return { commits, files, total: { commits: Number.isSafeInteger(count) && count >= commits.length ? count : commits.length, files: changed } };
}

/**
 * S7-11: the push the person approved in «Входящие»: exactly this commit to this branch of the remote, with the
 * person's own git settings and sign-in (their credential helper, their SSH agent). No hook, no tag, no force.
 */
export async function pushBranch(home: BranchHome, repository: string, url: string, name: string, head: string, user: string,
  /** Training and tests only: a remote that is a folder of this computer. */
  local = false) {
  const git = await program();
  if (!git || !(pushable(url) || (local && /^file:\/\/\//.test(url)))) return { ok: false as const, reason: 'Адрес удалённого репозитория не подходит.' };
  const clone = localClone(home, repository);
  const env: NodeJS.ProcessEnv = {
    HOME: user, PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', LC_ALL: 'C',
    GIT_DIR: join(clone, '.git'), GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: local ? 'file' : 'https:ssh',
    ...process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const args = ['-c', 'core.hooksPath=' + empty, '-c', 'push.followTags=false', '-c', 'push.recurseSubmodules=no', '-c', 'push.gpgSign=false',
    'push', '--porcelain', '--no-verify', url, `${localCommitId.parse(head)}:refs/heads/${repositoryBranch.parse(name)}`];
  return new Promise<{ ok: true } | { ok: false; reason: string }>(done => execFile(git, args,
    { cwd: clone, env, timeout: 120_000, maxBuffer: 262_144, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) return done({ ok: true });
      // git's own words, without the address: it may hold a user name or a token.
      const words = String(stderr).split('\n').map(line => line.replaceAll(url, '…').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '…').trim())
        .filter(line => line && !/^(?:To|hint:)/.test(line)).join(' ').slice(0, 400);
      done({ ok: false, reason: error.killed ? 'git не ответил за две минуты.' : words || 'git не смог отправить ветку.' });
    }));
}

/** Removes the branch's working copy and the branch; the clone goes with its last branch. */
export async function removeBranch(home: BranchHome, repository: string, branch: string, name: string, last: boolean) {
  const clone = localClone(home, repository);
  const tree = branchWorktree(home, branch);
  if (await plainFolder(clone)) {
    const git = await own(home, clone, join(clone, '.git')).catch(() => undefined);
    await git?.(['worktree', 'remove', '--force', tree]).catch(() => undefined);
    await git?.(['worktree', 'prune']).catch(() => undefined);
    await git?.(['branch', '-D', repositoryBranch.parse(name)]).catch(() => undefined);
  }
  if (inside(tree, home.workspace) && tree !== home.workspace) {
    await rm(tree, { recursive: true, force: true });
    await rm(tree + '-tmp', { recursive: true, force: true });
  }
  if (last && inside(clone, home.workspace) && clone !== home.workspace) await rm(clone, { recursive: true, force: true });
}

// Files of a working copy, for the editor: no link is followed, nothing inside `.git` is listed or read.
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The path inside the copy, with every folder on the way a real folder of it; undefined when one is a link. */
async function target(copy: WorkingCopy, path: string) {
  const parts = path.split('/');
  let at = copy.path;
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    const info = await lstat(at).catch(() => undefined);
    if (!info) return { full: join(copy.path, ...parts), missing: true as const };
    if (!info.isDirectory()) return undefined;
  }
  return { full: join(copy.path, ...parts), missing: false as const };
}
/**
 * The opened file is the one at the path, inside the copy. The agent of a session in the branch may change the copy
 * while the core works in it, for example put a link in place of a folder on the way, between the check and the open.
 */
async function settled(copy: WorkingCopy, path: string, file: Awaited<ReturnType<typeof open>>) {
  const full = join(copy.path, ...path.split('/'));
  const opened = await file.stat();
  const found = await target(copy, path);
  const named = await lstat(full).catch(() => undefined);
  return !!found && !found.missing && !!named && named.dev === opened.dev && named.ino === opened.ino &&
    await realpath(full).catch(() => '') === full && (await target(copy, path))?.missing === false;
}
/**
 * macOS: a new folder or an empty new file is made by a program in a sandbox that may write only inside the copy, so
 * that a link put on the way cannot take it elsewhere. Elsewhere a session in a branch has no agent that could.
 */
async function make(copy: WorkingCopy, kind: 'folder' | 'file', full: string) {
  if (process.platform !== 'darwin') {
    if (kind === 'folder') await mkdir(full, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    else await (await open(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)).close();
    return;
  }
  const profile = ['(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)', `(allow file-write* (subpath ${quoted(copy.path)}))`].join('\n');
  const [program, args] = kind === 'folder' ? ['/bin/mkdir', ['-m', '755', '--', full]] : ['/usr/bin/touch', ['--', full]];
  await new Promise<void>((done, fail) => execFile('/usr/bin/sandbox-exec', ['-p', profile, program, ...args], { timeout: 10_000, env: { PATH: '/usr/bin:/bin' } },
    error => error && !(kind === 'folder' && (error as { code?: unknown }).code === 1) ? fail(error) : done()));
}
export async function listFolder(copy: WorkingCopy, folder: string): Promise<BranchListing> {
  const found = folder ? await target(copy, folder + '/x') : { full: join(copy.path, 'x'), missing: false as const };
  if (!found || found.missing) return { entries: [], truncated: false };
  const at = dirname(found.full);
  if (folder && !(await lstat(at).catch(() => undefined))?.isDirectory()) return { entries: [], truncated: false };
  const before = await lstat(at).catch(() => undefined);
  const items = await readdir(at, { withFileTypes: true }).catch(() => []);
  // The folder is still the one of the copy: no link took its place while it was read.
  const after = await lstat(at).catch(() => undefined);
  if (!before || !after || before.ino !== after.ino || !after.isDirectory() || await realpath(at).catch(() => '') !== at ||
      (folder && (await target(copy, folder + '/x'))?.missing !== false)) return { entries: [], truncated: false };
  const entries = items.flatMap((item): BranchEntry[] => item.name === '.git' || item.name.length > 255 ? [] :
    item.isDirectory() ? [{ name: item.name, kind: 'folder' as const }] : item.isFile() ? [{ name: item.name, kind: 'file' as const }] : [])
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1) || a.name.localeCompare(b.name));
  return { entries: entries.slice(0, 2000), truncated: entries.length > 2000 };
}
async function readOpened(file: Awaited<ReturnType<typeof open>>): Promise<BranchFile> {
  const info = await file.stat();
  if (!info.isFile() || info.nlink !== 1) return { kind: 'missing' };
  if (info.size > maxEditedFile) return { kind: 'large' };
  const bytes = await file.readFile();
  if (bytes.length > maxEditedFile) return { kind: 'large' };
  if (bytes.includes(0)) return { kind: 'binary' };
  try { return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), version: digestOf(bytes) }; }
  catch { return { kind: 'binary' }; }
}
export async function readBranchFile(copy: WorkingCopy, path: string): Promise<BranchFile> {
  const found = await target(copy, path);
  if (!found || found.missing) return { kind: 'missing' };
  const file = await open(found.full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return { kind: 'missing' };
  try { return await settled(copy, path, file) ? await readOpened(file) : { kind: 'missing' }; } finally { await file.close(); }
}
/**
 * Saves the person's text only over the very version they opened: a file the agent or another program changed since
 * is not written, and its new content comes back, so that neither text is lost. `version` null: a new file.
 */
export async function writeBranchFile(copy: WorkingCopy, path: string, text: string, version: string | null): Promise<BranchSave> {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > maxEditedFile) throw new Error('File too large');
  const found = await target(copy, path);
  if (!found) return { saved: false, current: { kind: 'missing' } };
  if (found.missing) {
    if (version !== null) return { saved: false, current: { kind: 'missing' } };
    let at = copy.path;
    for (const part of path.split('/').slice(0, -1)) {
      at = join(at, part);
      await make(copy, 'folder', at).catch(() => undefined);
      const info = await lstat(at).catch(() => undefined);
      if (!info?.isDirectory() || await realpath(at).catch(() => '') !== at) return { saved: false, current: { kind: 'missing' } };
    }
  }
  if (version === null) {
    // A new file: made empty, then written like any other. One that is there already is not touched.
    if (await lstat(found.full).catch(() => undefined)) return { saved: false, current: await readBranchFile(copy, path) };
    const made = await make(copy, 'file', found.full).then(() => true, () => false);
    if (!made) return { saved: false, current: await readBranchFile(copy, path) };
  }
  const file = await open(found.full, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return { saved: false, current: { kind: 'missing' } };
  try {
    if (!await settled(copy, path, file)) return { saved: false, current: { kind: 'missing' } };
    const current = await readOpened(file);
    // A new file is the empty one just made; something else in its place is shown, not overwritten.
    const expected = version ?? digestOf(Buffer.alloc(0));
    if (current.kind !== 'text' || current.version !== expected) return { saved: false, current };
    await file.truncate(0);
    await file.write(bytes, 0, bytes.length, 0);
    await file.sync();
    // Something put another file in its place meanwhile (an editor that saves by rename, git checkout): the person's
    // text went to the old one, so it is not counted as saved, and what is there now comes back.
    const [opened, named] = [await file.stat(), await lstat(found.full).catch(() => undefined)];
    if (!named || named.dev !== opened.dev || named.ino !== opened.ino || opened.nlink !== 1)
      return { saved: false, current: await readBranchFile(copy, path) };
    return { saved: true, version: digestOf(bytes) };
  } finally { await file.close(); }
}
