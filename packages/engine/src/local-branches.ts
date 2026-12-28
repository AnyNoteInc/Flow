import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  localAuthor, localBranchId, localBranchName, localCommitId, maxEditedFile,
  type BranchFile, type BranchListing, type BranchPush, type BranchSave, type ChangedFile, type LocalAuthor,
} from '@flow/shared';
import { literal, type WorkingCopy } from './changes.js';
import {
  cloneFormat, emptyTrees, findGit, gitFor, personRepository, quoted, remoteHost, remotesOf, shownRemote, smallFile, words, type Git, type OpenRepository,
} from './local-repos.js';
import { removeFolder } from './remove-folder.js';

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

/** What a branch of Flow's started from: the person's own branch, or one only a remote has, as their last `git fetch` left it (S8-12). */
export interface BranchBase { branch: string; base: string; remote: string | null }
// In the clone the person's branches are `local/<name>`, one of a remote that a copy started from is `server/<remote>/<name>`,
// and `refs/flow/base/<branch id>` is the last commit Flow saw on a branch's base: it stays when the person removes the base.
const mirrored = ({ base, remote }: BranchBase) => 'refs/remotes/' + (remote === null ? 'local/' : `server/${remote}/`) + base;
const kept = (branch: string) => 'refs/flow/base/' + localBranchId.parse(branch);
/** Two names the disk may keep as one file: a clone has a place for one of them only. */
const onDisk = (name: string) => name.normalize('NFC').toLowerCase();

/** git on Flow's clone: no settings of the person, no hooks, no links checked out as links. */
async function own(home: BranchHome, path: string, dir: string, env?: NodeJS.ProcessEnv, timeout = 60_000): Promise<Git> {
  const program = await findGit();
  if (!program) throw new Error('No git');
  return gitFor(path, dir, home.quiet, { program }, ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false', '-c', 'user.useConfigOnly=false'], emptyTrees[await cloneFormat(dir)],
  { env: { GIT_CEILING_DIRECTORIES: dirname(path), ...env }, timeout });
}
async function plainFolder(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return !!info?.isDirectory() && await realpath(path).catch(() => '') === path;
}

const maxBases = 500;
/**
 * The person's branches and the bases of Flow's: each with the ref it has there, the one in Flow's clone and its commit.
 * The bases come first, then the branch the person is on, the usual main ones and the rest by their last commit.
 */
async function personTips(git: Git, branches: readonly BranchBase[]) {
  const bases = new Map(branches.map(item => [item.remote === null ? 'refs/heads/' + item.base : `refs/remotes/${item.remote}/${item.base}`, mirrored(item)]));
  const listed = (await git(['for-each-ref', '--sort=-committerdate', '--format=%(HEAD)%(objectname) %(refname)', 'refs/heads',
    ...[...bases.keys()].filter(ref => ref.startsWith('refs/remotes/'))], 33_554_432)).text.split('\n');
  const tips = listed.flatMap(line => {
    const [, head, commit, from] = /^([* ])([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/.exec(line) ?? [];
    const name = from?.startsWith('refs/heads/') ? from.slice('refs/heads/'.length) : null;
    const to = from && (bases.get(from) ?? (name !== null && localBranchName.safeParse(name).success ? 'refs/remotes/local/' + name : undefined));
    const current = head === '*';
    return to ? [{ from: from!, to, commit: commit!, name, current, rank: bases.has(from!) ? 0 : current ? 1 : name === 'main' || name === 'master' ? 2 : 3 }] : [];
  }).sort((a, b) => a.rank - b.rank);
  // Nor can `Fix` stand beside `fix/refund` there: packed names of a repository may do so where files cannot.
  const taken = new Set<string>(), folders = new Set<string>();
  return tips.filter(({ to }) => {
    const name = onDisk(to), above = name.split('/').slice(1, -1).map((_, at) => name.split('/').slice(0, at + 2).join('/'));
    if (taken.has(name) || folders.has(name) || above.some(folder => taken.has(folder))) return false;
    taken.add(name);
    for (const folder of above) folders.add(folder);
    return true;
  }).slice(0, maxBases + branches.length);
}
/**
 * Where a shallow clone of the person's was cut off. Flow's clone must know it before it takes commits that stand there:
 * git would miss their parents. Only commits the clone lacks: one it has with its parents keeps them.
 */
async function cutOff(person: OpenRepository, git: Git, dir: string) {
  const cut = (await smallFile(join(person.common, 'shallow'), 4_194_304) ?? '').split('\n').filter(line => commit.test(line));
  if (!cut.length) return;
  const answers = (await git(['cat-file', '--batch-check'], 4_194_304, undefined, cut.join('\n') + '\n')).text.split('\n');
  const missing = answers.flatMap(line => line.endsWith(' missing') ? [line.slice(0, -' missing'.length)] : []);
  const known = (await smallFile(join(dir, 'shallow'), 4_194_304) ?? '').split('\n').filter(Boolean);
  if (missing.length) await writeFile(join(dir, 'shallow'), [...new Set([...known, ...missing])].join('\n') + '\n', { mode: 0o600 });
}

/** The first commits of what the refs name, by first parents: a merged-in history of another project does not count. */
const roots = async (git: Git, ...refs: string[]) =>
  (await git(['rev-list', '--max-parents=0', '--first-parent', ...refs, '--'])).text.split('\n').filter(line => commit.test(line));
/** The commits the clone's names of the person's branches stand at, and the last ones seen on the bases of Flow's own. */
const seenRefs = ['refs/remotes/local', 'refs/remotes/server', 'refs/flow/base'];
/**
 * S7-10: whether the person's repository is the one Flow's clone was made of: a common branch tip, or else a common
 * first commit. The folder may have been confirmed anew, or the repository replaced in it, with another one at the same
 * place: its branches must not take the place of the old ones, and the old code must not go to its remote. Only the
 * person's own branches and HEAD speak for the repository: what a remote of it left there may be of another project. In a
 * shallow clone the first commit changes with every fetch: there the places its branches stood at before count too. This
 * tells apart repositories that were mixed up; one made on purpose to look like the other is not found out.
 */
async function sameHistory(person: Git, clone: Git) {
  const known = new Set((await clone(['for-each-ref', '--format=%(objectname)', ...seenRefs], 33_554_432)).text.split('\n').filter(line => commit.test(line)));
  const heads = (await person(['for-each-ref', '--format=%(objectname)', 'refs/heads'], 33_554_432)).text.split('\n');
  // A branch may name a commit the repository does not have: such a name proves nothing.
  const common = heads.find(id => known.has(id));
  if (common && (await person(['rev-parse', '-q', '--verify', common + '^{commit}'])).code === 0) return true;
  const ours = new Set(await roots(clone, '--branches', ...seenRefs.map(ref => '--glob=' + ref)));
  const head = (await person(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).code === 0 ? ['HEAD'] : [];
  if ((await roots(person, '--branches', ...head)).some(id => ours.has(id))) return true;
  const shallow = async (git: Git) => (await git(['rev-parse', '--is-shallow-repository'])).text.trim() === 'true';
  if (!await shallow(person) && !await shallow(clone)) return false;
  return (await person(['log', '-g', '--format=%H', '--branches', ...head, '--'], 33_554_432)).text.split('\n').some(id => known.has(id));
}

/**
 * Flow's clone of the person's repository, up to date with its branches and with the bases of Flow's own `branches`.
 * partial: the person's repository was fetched without a part of its files, so there is no whole branch to copy.
 * other: another repository stands at the place, and nothing of the clone changes.
 */
export async function syncClone(home: BranchHome, root: string, place: string, repository: string, branches: readonly BranchBase[] = []) {
  const clone = localClone(home, repository);
  for (const folder of [join(home.workspace, 'repos'), join(home.workspace, 'worktrees')]) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!inside(clone, home.flow)) throw new Error('Unexpected clone');
  const fresh = !await plainFolder(clone);
  const target = fresh ? join(home.workspace, 'repos', `.local-${repository}-${randomUUID()}`) : clone;
  const dir = join(target, '.git'), bundle = join(dir, 'flow-sync.bundle');
  const person = await personRepository(root, place, home.quiet, home.flow, [dir]);
  if (!person.ok) return { ok: false as const, reason: person.reason };
  try {
    if (fresh) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const program = await findGit();
      if (!program) return { ok: false as const, reason: 'git' as const };
      const init = gitFor(target, dir, home.quiet, { program });
      await init(['init', '-q', '--object-format=' + person.settings.format, '-b', 'flow-unused']);
      // Links of the repository come out as plain files with the link in them: nothing in a working copy leads elsewhere.
      // In the clone's own settings, so that every git that looks at a working copy (the changes, the terminal) agrees.
      for (const [key, value] of [['core.symlinks', 'false'], ['core.autocrlf', 'false'], ['gc.auto', '0']]) await init(['config', key!, value!]);
      await writeFile(join(dir, 'info', 'attributes'), '* !working-tree-encoding !ident !diff !filter !merge\n', { mode: 0o600 });
    }
    const git = await own(home, target, dir);
    if (!fresh && !await sameHistory(person.slow, git)) return { ok: false as const, reason: 'other' as const };
    const tips = await personTips(person.git, branches);
    const theirs = new Map(tips.map(tip => [tip.to, tip.commit]));
    // Only Flow's own names: the person may have added a remote in the terminal of a branch.
    const ours = new Map((await git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/local', 'refs/remotes/server', 'refs/flow/base'], 33_554_432)).text
      .split('\n').filter(Boolean).map(line => line.split(' ') as [string, string]));
    const write = async (lines: string[]) => { if (lines.length) await git(['update-ref', '--stdin'], undefined, undefined, lines.join('\n') + '\n'); };
    // Names that left the person's repository go first: `fix` would stand in the way of `fix/refund`. The base of a branch
    // made before S8-12 may be one of them, so its commit is kept now.
    const older = branches.filter(item => !ours.has(kept(item.branch)) && ours.has(mirrored(item)));
    const gone = [...ours.keys()].filter(ref => ref.startsWith('refs/remotes/') && !theirs.has(ref));
    await write([...older.map(item => `update ${kept(item.branch)} ${ours.get(mirrored(item))}`), ...gone.map(ref => 'delete ' + ref)]);
    // What the refs of the clone still reach: the bundle carries only what is new, and there is none when nothing is. Such a
    // commit may be gone from the person's repository, so git passes over ids it does not have.
    const known = new Set([...[...ours].filter(([ref]) => !gone.includes(ref)).map(([, id]) => id), ...older.map(item => ours.get(mirrored(item))!)]);
    const beyond = (names: string[]) => [...names, ...[...known].map(id => '^' + id)].join('\n') + '\n';
    if (tips.some(tip => !known.has(tip.commit)) &&
        (await person.slow(['rev-list', '-n', '1', '--ignore-missing', '--stdin'], undefined, undefined, beyond(tips.map(tip => tip.commit)))).text) {
      await person.slow(['bundle', 'create', bundle, '--ignore-missing', '--stdin'], 262_144, undefined, beyond(tips.map(tip => tip.from)));
      await cutOff(person, git, dir);
      // By pattern: git leaves a branch without a new commit out of the bundle, and one asked for by its name would fail the fetch.
      await (await own(home, target, dir, { GIT_ALLOW_PROTOCOL: 'file' }, 300_000))(['-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags',
        '--no-write-fetch-head', '--no-recurse-submodules', bundle, '+refs/heads/*:refs/remotes/local/*', '+refs/remotes/*:refs/remotes/server/*']);
      await rm(bundle, { force: true });
    }
    await write([...[...theirs].filter(([ref, id]) => ours.get(ref) !== id).map(([ref, id]) => `update ${ref} ${id}`),
      ...branches.filter(item => theirs.has(mirrored(item))).map(item => `update ${kept(item.branch)} ${theirs.get(mirrored(item))}`)]);
    if (fresh) await rename(target, clone);
    return { ok: true as const };
  } catch (error) {
    const partial = [...person.settings.values].some(([key, value]) => key === 'extensions.partialclone' || (/^remote\..+\.promisor$/.test(key) && value !== 'false'));
    return { ok: false as const, reason: (error as Error).message === 'git timed out' ? 'time' as const : partial ? 'partial' as const : 'git' as const };
  } finally {
    await rm(bundle, { force: true });
    if (fresh) await rm(target, { recursive: true, force: true });
  }
}

/**
 * What the person's repository offers without a clone: its branches, the commits the bases of Flow's `branches` are on now, where
 * a push goes and whose name a commit takes. `git` reads on in it. `repository`: also whether it is still the one Flow's clone
 * was made of.
 */
export async function personBranches(home: BranchHome, root: string, place: string, branches: readonly BranchBase[] = [], local = false, repository?: string) {
  const person = await personRepository(root, place, home.quiet, home.flow);
  if (!person.ok) return { ok: false as const, reason: person.reason };
  try {
    const tips = await personTips(person.git, branches);
    const commits = new Map(tips.map(tip => [tip.to, tip.commit]));
    const names = tips.flatMap(tip => tip.name === null ? [] : [tip.name]);
    const clone = repository === undefined ? undefined : localClone(home, repository);
    const same = !clone || await sameHistory(person.slow, await own(home, clone, join(clone, '.git')));
    return { ok: true as const, same, git: person.git, bases: names.slice(0, maxBases).sort(), current: tips.find(tip => tip.current)?.name ?? null,
      tips: new Map(branches.map(item => [item.branch, commits.get(mirrored(item))])),
      remote: pushTarget(person.settings.values, local), author: authorOf(person.settings.values) };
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
    return shown ? { name, url: address, shown, digest: pushDigest(address) } : undefined;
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
  const git = await findGit();
  if (!git) return null;
  const read = (key: string) => new Promise<string>(done => execFile(git, ['config', '--global', '--get', key],
    { cwd: quiet, env: { HOME: user, PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' }, timeout: 10_000, windowsHide: true },
    (error, stdout) => done(error ? '' : String(stdout).trim())));
  const author = localAuthor.safeParse({ name: await read('user.name'), email: await read('user.email') });
  return author.success ? author.data : null;
}

/**
 * A working copy of a branch of Flow's clone, from the commit its base had at the last sync. overlap: git keeps a branch as a
 * file, so `fix` and `fix/refund` do not go together.
 */
export async function createBranch(home: BranchHome, repository: string, from: BranchBase, name: string) {
  const clone = localClone(home, repository);
  const tree = branchWorktree(home, from.branch);
  if (!await plainFolder(clone) || await lstat(tree).catch(() => undefined)) return { ok: false as const, reason: 'git' as const };
  const git = await own(home, clone, join(clone, '.git'), undefined, 300_000);
  const start = (await git(['rev-parse', '-q', '--verify', kept(from.branch) + '^{commit}'])).text.trim();
  const wanted = onDisk(localBranchName.parse(name));
  const taken = (await git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'])).text.split('\n').filter(Boolean).map(onDisk);
  const reason = !start ? 'base' as const : taken.includes(wanted) ? 'exists' as const :
    taken.some(item => item.startsWith(wanted + '/') || wanted.startsWith(item + '/')) ? 'overlap' as const : undefined;
  try {
    if (reason) throw new Error(reason);
    if ((await git(['worktree', 'add', '-q', '--no-track', '-b', name, tree, start])).code !== 0) throw new Error('git');
    // The temporary folder of a chat session in the branch: its tools write there, not in shared folders (code-access.ts).
    await mkdir(tree + '-tmp', { mode: 0o700 });
    return { ok: true as const, copy: await branchCopy(home, repository, from.branch) };
  } catch (error) {
    await git(['update-ref', '-d', kept(from.branch)]).catch(() => undefined);
    if (reason) return { ok: false as const, reason };
    await git(['worktree', 'remove', '--force', tree]).catch(() => undefined);
    await git(['worktree', 'prune']).catch(() => undefined);
    await git(['branch', '-D', name]).catch(() => undefined);
    return { ok: false as const, reason: (error as Error).message === 'git timed out' ? 'time' as const : 'git' as const };
  }
}

/** The working copy of the branch, when Flow's clone still has it registered; its own `.git` file is not read. */
export async function branchCopy(home: BranchHome, repository: string, branch: string): Promise<WorkingCopy | undefined> {
  const [clone, path] = [localClone(home, repository), branchWorktree(home, branch)];
  const dir = join(clone, '.git', 'worktrees', localBranchId.parse(branch));
  if (!await plainFolder(path) || !await plainFolder(dir)) return undefined;
  const back = await smallFile(join(dir, 'gitdir'));
  return back?.trim() === join(path, '.git') ? { path, dir, quiet: home.quiet } : undefined;
}

/** The last commit Flow saw on the branch's base; for a branch made before S8-12, the base's own ref or where its copy began. */
async function baseOf(git: Git, from: BranchBase) {
  for (const ref of [kept(from.branch), mirrored(from)]) {
    const { code, text } = await git(['rev-parse', '-q', '--verify', ref + '^{commit}']);
    if (code === 0) return text.trim();
  }
  const began = (await git(['log', '-g', '--no-show-signature', '--format=%H', 'HEAD', '--'], 16_777_216)).text.trim().split('\n').at(-1);
  if (!began || !commit.test(began)) throw new Error('Unknown base');
  return began;
}
/** How many commits `other` has that HEAD lacks, and the other way round. */
async function apart(git: Git, other: string) {
  const [behind, ahead] = (await git(['rev-list', '--left-right', '--count', other + '...HEAD', '--'])).text.trim().split('\t').map(Number);
  return { behind: behind!, ahead: ahead! };
}
/**
 * Where the branch is: its last commit, how far it went from its base and how much is not committed (null: git could not
 * list it). `tip`: the commit the base has in the person's repository now. The branch is outdated when that one is not in it.
 */
export async function branchState(home: BranchHome, copy: WorkingCopy, from: BranchBase, tip?: string) {
  const git = await own(home, copy.path, copy.dir, undefined, 20_000);
  const [head, distance, changes] = await Promise.all([
    git(['rev-parse', '-q', '--verify', 'HEAD^{commit}']).then(({ text }) => text.trim() || null),
    (async () => {
      const seen = tip && await apart(git, tip).catch(() => undefined);
      if (seen) return { ahead: seen.ahead, outdated: seen.behind > 0 };
      // The clone does not have that commit yet, so neither does the branch.
      const { ahead, behind } = await apart(git, await baseOf(git, from));
      return { ahead, outdated: !!tip || behind > 0 };
    })(),
    // A repository inside the copy ends with a slash: Flow's commit leaves it out.
    git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--no-renames'], 33_554_432)
      .then(({ text }) => text.split('\0').filter(entry => entry && !entry.endsWith('/')).length, () => null),
  ]);
  return { head, ...distance, changes };
}

const signed = ({ name, email }: LocalAuthor) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
/**
 * S8-12: brings the later commits of the base, as the last sync left them, into the branch. A branch without commits of its
 * own moves on to them; another gets a merge under the person's name. Nothing is touched when the copy has work that is
 * not committed (changes), when a file of the base would replace one git does not know, or when both changed the same lines
 * (conflict). author: a merge needs a name, and there is none.
 */
export async function updateBranch(home: BranchHome, copy: WorkingCopy, from: BranchBase, name: string, author: LocalAuthor | null) {
  const git = await own(home, copy.path, copy.dir, author ? signed(localAuthor.parse(author)) : undefined, 300_000);
  const base = await baseOf(git, from);
  const { ahead, behind } = await apart(git, base);
  if (!behind) return { ok: true as const, updated: 0 };
  if ((await git(['diff', '--quiet', '--no-ext-diff', '--ignore-submodules=all', 'HEAD', '--'])).code !== 0) return { ok: false as const, reason: 'changes' as const };
  if (ahead && !author) return { ok: false as const, reason: 'author' as const };
  let result = base;
  if (ahead) {
    const merged = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', base], 4_194_304);
    if (merged.code !== 0) return { ok: false as const, reason: 'conflict' as const };
    result = merged.text.split('\n')[0]!;
  }
  // git itself would silently replace a file it is told to ignore, such as a local `.env`.
  const added = (await git(['diff', '--no-ext-diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', 'HEAD', result, '--'], 33_554_432)).text.split('\0').filter(Boolean);
  const looked = new Set<string>();
  for (const path of added) for (let at = path.indexOf('/'); ; at = path.indexOf('/', at + 1)) {
    const part = at < 0 ? path : path.slice(0, at);
    // A folder on the way takes the new file in; a file there, or anything in the file's own place, stands in the way.
    const info = looked.has(part) ? undefined : await lstat(join(copy.path, part)).catch(() => undefined);
    looked.add(part);
    if (info && (at < 0 || !info.isDirectory()) && (await git(['ls-files', '--others', '-z', '--', literal(part)], 33_554_432)).text)
      return { ok: false as const, reason: 'changes' as const };
    if (at < 0) break;
  }
  const shown = from.remote === null ? `branch '${from.base}'` : `remote-tracking branch '${from.remote}/${from.base}'`;
  const done = await git(['merge', '-q', '--no-overwrite-ignore', '--no-autostash', ...ahead ?
    ['--no-ff', '--no-edit', '--no-verify', '--no-gpg-sign', '-m', `Merge ${shown} into ${localBranchName.parse(name)}`] : ['--ff-only'], base]).catch(() => undefined);
  if (done?.code === 0) return { ok: true as const, updated: behind };
  await git(['merge', '--abort']).catch(() => undefined);
  return { ok: false as const, reason: 'git' as const };
}

/** Commits everything changed in the working copy under the person's name. */
export async function commitBranch(home: BranchHome, copy: WorkingCopy, message: string, author: LocalAuthor) {
  const git = await own(home, copy.path, copy.dir, signed(localAuthor.parse(author)));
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

/**
 * What a push of the branch would carry: its commits since the base, the files they change and what else goes along (bug 15).
 * `pushed`: the commit Flow sent to this very remote before. `person`: the person's repository, which knows the server as of
 * its last `git fetch`. `hidden`: commits of the base the server does not have; null: the person's repository no longer has
 * them, so nobody can tell. `server`: whether the branch is there; same: with this very commit.
 */
export async function branchOutgoing(home: BranchHome, copy: WorkingCopy, from: BranchBase, { name, head, pushed }: { name: string; head: string; pushed: string | null },
  person: { git: Git; remote: string }) {
  const git = await own(home, copy.path, copy.dir);
  const ids = (text: string) => text.split('\n').filter(line => commit.test(line));
  const base = await baseOf(git, from);
  const range = `${base}..${localCommitId.parse(head)}`;
  const commits = (await git(['log', '--no-show-signature', '--no-mailmap', '--encoding=UTF-8', '-n', '50', '--format=%H%x00%s', range, '--'])).text.split('\n')
    .flatMap(line => { const [id, subject] = line.split('\0'); return id && commit.test(id) ? [{ id, subject: words(subject, 300) }] : []; });
  const count = Number((await git(['rev-list', '--count', range, '--'])).text.trim());
  // Everything below these came with the base. None: the two have nothing in common, and all of it is in the list.
  const shared = ids((await git(['merge-base', '--all', head, base])).text);
  const files: ChangedFile[] = [];
  const listed = (await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z',
    shared[0] ?? emptyTrees[await cloneFormat(copy.dir)]!, head, '--'], 16_777_216)).text.split('\0');
  let changed = 0;
  for (let at = 0; at + 1 < listed.length; at += 2) {
    const [state, path] = [listed[at]!, listed[at + 1]!];
    if (!path) continue;
    changed++;
    if (files.length >= 500 || path.length > 4096) continue;
    files.push({ path, binary: false, status: state === 'A' ? 'added' : state === 'D' ? 'deleted' : state === 'T' ? 'typechange' : 'modified' });
  }
  const has = async (id: string) => (await git(['rev-parse', '-q', '--verify', id + '^{commit}'])).code === 0;
  const within = async (id: string, other: string) => (await git(['merge-base', '--is-ancestor', id, other])).code === 0;
  const sent = pushed && await has(pushed) ? pushed : undefined;
  const already = sent && shared.length ? ids((await git(['merge-base', '--all', sent, ...shared])).text) : [];
  const hidden = shared.length ? await person.git(['rev-list', '--count', ...shared, ...already.map(id => '^' + id), '--not', '--remotes=' + person.remote, '--'])
    .then(({ text }) => Number(text.trim()), () => null) : 0;
  const fetched = (await person.git(['rev-parse', '-q', '--verify', `refs/remotes/${person.remote}/${name}^{commit}`])).text.trim() || undefined;
  // The later of the two is what the server has. A commit the clone has never seen is not in the branch.
  const known = !fetched || await has(fetched);
  const there = sent && known && (!fetched || await within(fetched, sent)) ? sent : fetched;
  const server: NonNullable<BranchPush['server']> | 'same' = !there ? 'new' : there === head ? 'same' : known && await within(there, head) ? 'update' : 'diverged';
  return { commits, files, total: { commits: Number.isSafeInteger(count) && count >= commits.length ? count : commits.length, files: changed }, hidden, server };
}

const plain = (value: string) => /^[A-Za-z0-9_@+:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
/**
 * S8-12: what the person types in a terminal to take a branch from Flow into their own repository at `path`, without a server.
 * `on`: they are on that branch now, and git fetches into no branch that is checked out.
 */
export function fetchCommand(home: BranchHome, repository: string, name: string, path: string, on: boolean) {
  // A sign or a word git reads in its own way at the start of a name needs the whole one.
  const ref = /^(?:\+|(?:heads|tags|remotes)\/)/.test(name) ? 'refs/heads/' + name : name;
  return ['git', '-C', path, ...on ? ['pull', '--ff-only', localClone(home, repository), ref] : ['fetch', localClone(home, repository), `${ref}:${ref}`]].map(plain).join(' ');
}

/**
 * S7-11: the push the person approved in «Входящие»: exactly this commit to this branch of the remote, with the
 * person's own git settings and sign-in (their credential helper, their SSH agent). No hook, no tag, no force.
 */
export async function pushBranch(home: BranchHome, repository: string, url: string, name: string, head: string, user: string,
  /** Training and tests only: a remote that is a folder of this computer. */
  local = false) {
  const git = await findGit();
  if (!git || !(pushable(url) || (local && /^file:\/\/\//.test(url)))) return { ok: false as const, reason: 'Адрес удалённого репозитория не подходит.' };
  const clone = localClone(home, repository);
  const env: NodeJS.ProcessEnv = {
    HOME: user, PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', LC_ALL: 'C',
    GIT_DIR: join(clone, '.git'), GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: local ? 'file' : 'https:ssh',
    ...process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  };
  const args = ['-c', 'core.hooksPath=' + empty, '-c', 'push.followTags=false', '-c', 'push.recurseSubmodules=no', '-c', 'push.gpgSign=false',
    'push', '--porcelain', '--no-verify', url, `${localCommitId.parse(head)}:refs/heads/${localBranchName.parse(name)}`];
  return new Promise<{ ok: true } | { ok: false; reason: string }>(done => execFile(git, args,
    { cwd: clone, env, timeout: 120_000, maxBuffer: 262_144, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) return done({ ok: true });
      // git's own words, without the address: it may hold a user name or a token.
      const words = String(stderr).split('\n').map(line => line.replaceAll(url, '…').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '…').trim())
        .filter(line => line && !/^(?:To|hint:)/.test(line)).join(' ').slice(0, 400);
      done({ ok: false, reason: error.killed ? 'git не ответил за две минуты.' : words || 'git не смог отправить ветку.' });
    }));
}

/** The clone's record of the copy, and no other: a prune would also drop the copies whose .git file someone deleted. */
async function forgetCopy(clone: string, tree: string, branch: string) {
  const records = join(clone, '.git', 'worktrees');
  for (const name of await readdir(records).catch(() => [])) {
    const back = (await smallFile(join(records, name, 'gitdir')))?.trim();
    if (back ? back === join(tree, '.git') : name === branch) await removeFolder(join(records, name));
  }
}
/**
 * Removes the branch's working copy and the branch; the clone goes with its last branch. The agent writes to the copy and its
 * temporary folder, commands of the terminal to the clone too, and a process they left may still do so. So no `git worktree
 * remove`: git could write to the clone and all the person's files, and a folder swapped for a link would lead it there.
 */
export async function removeBranch(home: BranchHome, repository: string, branch: string, name: string, last: boolean) {
  const clone = localClone(home, repository);
  const tree = branchWorktree(home, branch);
  if (await plainFolder(clone)) {
    await forgetCopy(clone, tree, branch).catch(() => undefined);
    const git = await own(home, clone, join(clone, '.git')).catch(() => undefined);
    await git?.(['branch', '-D', localBranchName.parse(name)]).catch(() => undefined);
    await git?.(['update-ref', '-d', kept(branch)]).catch(() => undefined);
  }
  if (inside(tree, home.workspace) && tree !== home.workspace) {
    await removeFolder(tree);
    await removeFolder(tree + '-tmp');
  }
  if (last && inside(clone, home.workspace) && clone !== home.workspace) await removeFolder(clone);
}

// Files of a working copy, for the editor, and of the person's folder, to look at (S8-12): no link is followed, nothing
// inside `.git` is listed or read.
type Place = Pick<WorkingCopy, 'path'>;
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The path inside the copy, with every folder on the way a real folder of it; undefined when one is a link. */
async function target(copy: Place, path: string) {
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
async function settled(copy: Place, path: string, file: Awaited<ReturnType<typeof open>>) {
  const full = join(copy.path, ...path.split('/'));
  const opened = await file.stat();
  const found = await target(copy, path);
  const named = await lstat(full).catch(() => undefined);
  // git names a file with whole letters where the disk may keep «й» as two: the same name to both.
  return !!found && !found.missing && !!named && named.dev === opened.dev && named.ino === opened.ino &&
    (await realpath(full).catch(() => '')).normalize('NFC') === full.normalize('NFC') && (await target(copy, path))?.missing === false;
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
/** A folder with the links in it, folders first; undefined: there is no such folder, or the way to it goes through a link. */
export async function readFolder(copy: Place, folder: string) {
  const found = await target(copy, folder ? folder + '/x' : 'x');
  if (!found || found.missing) return undefined;
  const at = dirname(found.full);
  const before = await lstat(at).catch(() => undefined);
  if (!before?.isDirectory()) return undefined;
  const items = await readdir(at, { withFileTypes: true }).catch(() => undefined);
  // The folder is still the one of the copy: no link took its place while it was read.
  const after = await lstat(at).catch(() => undefined);
  if (!items || before.ino !== after?.ino || !after.isDirectory() || (await realpath(at).catch(() => '')).normalize('NFC') !== at.normalize('NFC') ||
      (folder && (await target(copy, folder + '/x'))?.missing !== false)) return undefined;
  return items.flatMap(item => {
    const kind = item.isDirectory() ? 'folder' as const : item.isFile() ? 'file' as const : item.isSymbolicLink() ? 'link' as const : undefined;
    return !kind || item.name === '.git' || item.name.length > 255 ? [] : [{ name: item.name, kind }];
  }).sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || a.name.localeCompare(b.name));
}
export async function listFolder(copy: WorkingCopy, folder: string): Promise<BranchListing> {
  const entries = (await readFolder(copy, folder) ?? []).flatMap(({ name, kind }) => kind === 'link' ? [] : [{ name, kind }]);
  return { entries: entries.slice(0, 2000), truncated: entries.length > 2000 };
}
async function readOpened(file: Awaited<ReturnType<typeof open>>): Promise<BranchFile> {
  const info = await file.stat();
  if (!info.isFile() || info.nlink !== 1) return { kind: 'missing' };
  if (info.size > maxEditedFile) return { kind: 'large' };
  const bytes = await file.readFile();
  if (bytes.length > maxEditedFile) return { kind: 'large' };
  const text = textOf(bytes);
  return text === undefined ? { kind: 'binary' } : { kind: 'text', text, version: digestOf(bytes) };
}
/** The very text of the file, a byte order mark at its start too; undefined when it is no text. */
export function textOf(bytes: Buffer) {
  if (bytes.includes(0)) return undefined;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
}
/** What `read` finds in the file at the path; undefined when there is none, or the way to it goes through a link. */
export async function readInside<T>(copy: Place, path: string, read: (file: Awaited<ReturnType<typeof open>>) => Promise<T>): Promise<T | undefined> {
  const found = await target(copy, path);
  if (!found || found.missing) return undefined;
  const file = await open(found.full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  try { return file && await settled(copy, path, file) ? await read(file) : undefined; } finally { await file?.close(); }
}
/** Where a link at the path leads, unread; undefined: there is no link. */
export async function readLinkInside(copy: Place, path: string) {
  const found = await target(copy, path);
  if (!found || found.missing || !(await lstat(found.full).catch(() => undefined))?.isSymbolicLink()) return undefined;
  const to = await readlink(found.full).catch(() => undefined);
  return (await target(copy, path))?.missing === false ? to : undefined;
}
export const readBranchFile = async (copy: Place, path: string): Promise<BranchFile> => await readInside(copy, path, readOpened) ?? { kind: 'missing' };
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
    // Over the old text, and only then cut: a failure in between leaves a text, not an empty file (S8-12).
    for (let at = 0; at < bytes.length;) at += (await file.write(bytes, at, bytes.length - at, at)).bytesWritten;
    await file.truncate(bytes.length);
    await file.sync();
    // Something put another file in its place meanwhile (an editor that saves by rename, git checkout): the person's
    // text went to the old one, so it is not counted as saved, and what is there now comes back.
    const [opened, named] = [await file.stat(), await lstat(found.full).catch(() => undefined)];
    if (!named || named.dev !== opened.dev || named.ino !== opened.ino || opened.nlink !== 1)
      return { saved: false, current: await readBranchFile(copy, path) };
    return { saved: true, version: digestOf(bytes) };
  } finally { await file.close(); }
}
