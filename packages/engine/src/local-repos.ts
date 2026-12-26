import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  credentialLiteral, maxLocalNodes, type ChangedFile, type LocalNode, type LocalRepository, type RepositoryLanguage,
} from '@flow/shared';

// S7-10: a folder of the person's own repositories, outside Flow's folder. The walk never follows a link, does not
// enter node_modules or another disk and stops at its limits. git reads a repository without the person's settings,
// and without any program the repository's own Git settings or attributes name: those are the person's files, or a
// stranger's, cloned into the folder.

const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
const maxDepth = 12;
const maxEntries = 60_000;
const walkTime = 10_000;
export const nodeId = (path: string) => createHash('sha256').update('local-node\0' + path).digest('hex').slice(0, 32);
const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);

/** The folder as it is now: a real folder at this very path. Its device and inode tell it from one put in its place. */
export async function folderIdentity(path: string) {
  if (!isAbsolute(path)) return undefined;
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isDirectory() || await realpath(path).catch(() => '') !== path) return undefined;
  return { digest: createHash('sha256').update(JSON.stringify([path, info.dev, info.ino, info.birthtimeMs])).digest('hex'), device: info.dev };
}

export interface FolderWalk {
  nodes: LocalNode[];
  /** Where each node is inside the folder: for the core only. */
  places: Map<string, string>;
  repositories: number;
  truncated: boolean;
  skipped: { links: number; modules: number; devices: number };
}

/**
 * The repositories in the folder and the folders that lead to them. A repository is a folder with `.git` in it (a
 * folder, or a file for a worktree or a submodule); the walk goes on inside it, so nested repositories show too.
 * `avoid`: folders not to enter, such as Flow's own.
 */
export async function walkFolder(root: string, device: number, avoid: readonly string[] = [], now = Date.now): Promise<FolderWalk> {
  const deadline = now() + walkTime;
  const skipped = { links: 0, modules: 0, devices: 0 };
  let entries = 0, truncated = false;
  const repositories = new Set<string>();
  const parents = new Map<string, string | null>();
  const queue: { path: string; depth: number }[] = [{ path: '', depth: 0 }];
  parents.set('', null);
  while (queue.length) {
    if (now() > deadline || entries > maxEntries) { truncated = true; break; }
    const { path, depth } = queue.shift()!;
    const full = path ? join(root, path) : root;
    const items = await opendir(full).catch(() => undefined);
    if (!items) continue;
    try {
      // The limits hold inside a folder too: one with many thousands of entries stops the walk where it is.
      for await (const item of items) {
        if (++entries > maxEntries || now() > deadline) break;
        if (item.name === '.git') {
          if (item.isDirectory() || item.isFile()) repositories.add(path);
          else if (item.isSymbolicLink()) skipped.links++;
          continue;
        }
        if (item.isSymbolicLink()) { skipped.links++; continue; }
        if (!item.isDirectory()) continue;
        if (item.name === 'node_modules') { skipped.modules++; continue; }
        // Hidden folders hold tools' data and caches, not the person's repositories.
        if (item.name.startsWith('.')) continue;
        const child = path ? join(path, item.name) : item.name;
        const target = join(root, child);
        if (avoid.some(place => inside(target, place))) continue;
        if (depth + 1 > maxDepth) { truncated = true; continue; }
        const info = await lstat(target).catch(() => undefined);
        if (!info?.isDirectory()) continue;
        if (info.dev !== device) { skipped.devices++; continue; }
        parents.set(child, path);
        queue.push({ path: child, depth: depth + 1 });
      }
    } catch { /* A folder that went away while it was read: what was read stays. */ }
  }
  // Only the way to a repository is shown: the root, the repositories and the folders above them.
  const kept = new Set<string>(['']);
  for (const repository of repositories) {
    for (let at: string | null | undefined = repository; at !== null && at !== undefined && !kept.has(at); at = parents.get(at)) kept.add(at);
  }
  const ordered = [...kept].sort((a, b) => a.split(sep).length - b.split(sep).length || a.localeCompare(b));
  if (ordered.length > maxLocalNodes) truncated = true;
  const nodes: LocalNode[] = [];
  const places = new Map<string, string>();
  for (const path of ordered.slice(0, maxLocalNodes)) {
    const parent = path === '' ? null : parents.get(path) ?? '';
    if (parent !== null && !places.has(nodeId(parent))) continue;
    const id = nodeId(path);
    nodes.push({ id, parent: parent === null ? null : nodeId(parent), name: (path === '' ? basename(root) : basename(path)).slice(0, 255) || '/',
      kind: repositories.has(path) ? 'repository' : 'folder' });
    places.set(id, path);
  }
  return { nodes, places, repositories: [...repositories].filter(path => places.has(nodeId(path))).length, truncated, skipped };
}

/** A small file of Git's own, opened without following a link or waiting on a pipe. */
async function small(path: string, limit = 4096) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) return undefined;
    return (await file.readFile()).toString('utf8');
  } finally { await file.close(); }
}
/** What is at the path, without following a link: nothing, a plain file, a folder or something else. */
async function kind(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return !info ? 'none' : info.isFile() ? 'file' : info.isDirectory() ? 'folder' : 'other';
}
const gitEntries = 200_000;
/**
 * Every entry of a Git folder is a plain file or folder: a link among objects, refs, reftable or a shared index would
 * make git read another repository. Too many entries to look at, or a pipe or device: not read either.
 */
async function plainGit(dir: string) {
  const queue = [dir];
  let entries = 0;
  while (queue.length) {
    const at = queue.shift()!;
    const folder = await opendir(at).catch(() => undefined);
    if (!folder) return false;
    try {
      for await (const item of folder) {
        if (++entries > gitEntries) return false;
        if (item.isDirectory()) queue.push(join(at, item.name));
        else if (!item.isFile()) return false;
      }
    } catch { return false; }
  }
  return true;
}
/**
 * The repository's Git folder, if all its Git data is inside the picked folder and outside Flow's. A `.git` file names
 * the Git folder: a worktree or a submodule. `commondir` names the one a worktree shares, alternates another
 * repository's objects; a link among Git's own files would lead elsewhere too.
 */
async function gitFolder(root: string, path: string, flow?: string): Promise<{ dir: string; common: string } | 'foreign' | 'missing'> {
  const dot = join(path, '.git');
  const info = await lstat(dot).catch(() => undefined);
  if (!info) return 'missing';
  let dir = dot;
  if (info.isFile()) {
    const named = /^gitdir: (.+)\n?$/.exec(await small(dot) ?? '')?.[1];
    if (!named) return 'missing';
    if (named !== named.trim()) return 'foreign';
    dir = await realpath(resolve(path, named)).catch(() => '');
    if (!dir || !inside(dir, root)) return 'foreign';
  } else if (!info.isDirectory() || await realpath(dot).catch(() => '') !== dot) return 'missing';
  const places = [dir];
  const common = await small(join(dir, 'commondir'));
  if (common === undefined && await kind(join(dir, 'commondir')) !== 'none') return 'foreign';
  if (common !== undefined) {
    // git drops only the line ending: a path with a space or tab at its edges names another folder than it seems.
    const named = common.replace(/[\r\n]+$/, '');
    if (!named || named !== named.trim()) return 'foreign';
    const shared = await realpath(resolve(dir, named)).catch(() => '');
    if (!shared || !inside(shared, root)) return 'foreign';
    places.push(shared);
  }
  for (const place of places) {
    if (flow && inside(place, flow)) return 'foreign';
    for (const name of ['objects/info/alternates', 'objects/info/http-alternates']) if (await kind(join(place, name)) !== 'none') return 'foreign';
    if (!await plainGit(place)) return 'foreign';
    // A ref table list names its tables: only plain names of this folder.
    const tables = await kind(join(place, 'reftable', 'tables.list')) === 'file' ? await small(join(place, 'reftable', 'tables.list'), 65_536) : '';
    if (tables === undefined || tables.split('\n').some(line => line && !/^0x[0-9a-f]{12}-0x[0-9a-f]{12}-[0-9a-f]{8}\.ref$/.test(line))) return 'foreign';
  }
  return await kind(join(dir, 'HEAD')) === 'file' ? { dir, common: places.at(-1)! } : 'missing';
}

export type Git = (args: string[], maxBuffer?: number) => Promise<{ text: string; code: number }>;
/**
 * git without the person's settings, hooks, pager or network. The repository's own settings stay readable, so every
 * setting that names a program for what is read here is overruled on the command line, and so is each filter the
 * repository defines: `.git/info/attributes` could ask for it, which `--attr-source` does not cover.
 */
/** The git program itself, not the `/usr/bin` stand-in that asks xcrun and writes its cache. */
let gitProgram: Promise<string | undefined> | undefined;
export function findGit() {
  const found = gitProgram ??= (async () => {
    const named = await new Promise<string>(done => execFile('/usr/bin/xcrun', ['--find', 'git'], { timeout: 10_000, env: { PATH: '/usr/bin:/bin' } },
      (error, stdout) => done(error ? '' : String(stdout).trim())));
    for (const candidate of [named, '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
      const found = candidate && await realpath(candidate).catch(() => '');
      if (found && found !== '/usr/bin/git' && (await lstat(found).catch(() => undefined))?.isFile()) return found;
    }
    return undefined;
  })();
  // Not found now: the person may install the developer tools, and the next look finds them.
  void found.then(program => { if (!program && gitProgram === found) gitProgram = undefined; });
  return found;
}
export const quoted = (path: string) => {
  if ([...path].some(char => char.charCodeAt(0) < 32)) throw new Error('Unusual path');
  return '"' + path.replace(/[\\"]/g, char => '\\' + char) + '"';
};
/**
 * S7-10, macOS: git runs in a sandbox that reads only the system, git's own files and the picked folder (never Flow's
 * folder), writes nothing, opens no network and starts no other program. A repository's files can name paths in many
 * ways (alternates, pack indexes, ref tables); the checks above catch the known ones, the sandbox the rest.
 */
export function gitSandbox(program: string, root: string, quiet: string, flow?: string, writable: readonly string[] = []) {
  const prefix = dirname(dirname(program));
  const brew = ['/opt/homebrew', '/usr/local'].find(place => inside(program, place));
  return ['(version 1)', '(allow default)', '(deny network*)', '(deny process-exec)',
    `(allow process-exec (literal ${quoted(program)}) (subpath ${quoted(join(prefix, 'libexec', 'git-core'))}))`,
    '(deny file-write*)', '(allow file-write* (literal "/dev/null"))', '(deny file-read-data)',
    `(allow file-read-data (literal "/") (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/bin") (subpath "/private/var/db") ` +
      `(subpath "/dev") (subpath "/private/etc") (subpath ${quoted(prefix)})${brew ? ` (subpath ${quoted(brew)})` : ''} (subpath ${quoted(root)}))`,
    ...flow ? [`(deny file-read-data (subpath ${quoted(flow)}))`] : [],
    `(allow file-read-data (subpath ${quoted(quiet)}))`,
    // S7-11: Flow's own clone of the repository, which git fills from the person's one.
    ...writable.flatMap(place => [`(allow file-read-data (subpath ${quoted(place)}))`, `(allow file-write* (subpath ${quoted(place)}))`])].join('\n');
}
export interface Jail { program: string; profile?: string }
async function jail(root: string, quiet: string, flow?: string, writable: readonly string[] = []): Promise<Jail | undefined> {
  if (process.platform !== 'darwin') return { program: 'git' };
  const program = await findGit();
  return program ? { program, profile: gitSandbox(program, root, quiet, flow, writable) } : undefined;
}

/** `more`: what one call changes: git's environment (a protocol it may use) and how long it may take. */
export function gitFor(path: string, dir: string, quiet: string, where: Jail, extra: string[] = [], tree?: string,
  more: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Git {
  const env: NodeJS.ProcessEnv = {
    HOME: quiet, XDG_CONFIG_HOME: quiet, GIT_DIR: dir, GIT_WORK_TREE: path, GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: empty,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ASKPASS: '', SSH_ASKPASS: '',
    GIT_ALLOW_PROTOCOL: '', GIT_CEILING_DIRECTORIES: dirname(path), GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C',
    PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...more.env,
  };
  const flags = ['-c', 'core.hooksPath=' + empty, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.quotePath=false',
    '-c', 'core.excludesFile=' + empty, '-c', 'core.attributesFile=' + empty, '-c', 'core.pager=cat', '-c', 'core.sshCommand=false',
    '-c', 'diff.external=', '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false', '-c', 'log.showSignature=false',
    '-c', 'gpg.program=false', '-c', 'protocol.allow=never', '-c', 'credential.helper=', '-c', 'core.alternateRefsCommand=',
    // A pack index names its packs, and a path there could lead out of the folder; git finds the packs without it.
    '-c', 'core.multiPackIndex=false', '-c', 'core.commitGraph=false',
    ...extra, '--no-pager', '--no-replace-objects', ...tree ? ['--attr-source=' + tree] : []];
  return (args, maxBuffer = 1_048_576) => new Promise((done, fail) => {
    const [program, list] = where.profile ? ['/usr/bin/sandbox-exec', ['-p', where.profile, where.program, ...flags, ...args]] : [where.program, [...flags, ...args]];
    execFile(program, list, { cwd: path, env, timeout: more.timeout ?? 15_000, maxBuffer, encoding: 'buffer', windowsHide: true }, (error, stdout) => {
      if (!error) return done({ text: stdout.toString('utf8'), code: 0 });
      if (typeof error.code === 'number' && error.code === 1) return done({ text: stdout.toString('utf8'), code: 1 });
      fail(new Error(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'git output too large' : error.killed ? 'git timed out' : 'git failed'));
    });
  });
}
/** The empty tree of each object format: attributes are read from it, not from the files of the repository. */
export const emptyTrees: Record<string, string> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};
/**
 * The repository's settings, read once. Every file they come from is inside the picked folder: `include.path` could
 * name another. Every filter they define is emptied, a filter without a name too: git then runs none of them.
 */
async function settings(git: Git, path: string, root: string, flow?: string) {
  const items = (await git(['config', '--list', '--show-origin', '--includes', '-z'], 262_144)).text.split('\0');
  const names = new Set<string>();
  const values = new Map<string, string>();
  let format = 'sha1';
  for (let at = 0; at + 1 < items.length; at += 2) {
    const [origin, entry] = [items[at]!, items[at + 1]!];
    if (origin.startsWith('file:')) {
      const file = await realpath(resolve(path, origin.slice(5))).catch(() => '');
      if (!file || !inside(file, root) || (flow && inside(file, flow))) return 'foreign';
    } else if (origin !== 'command line:') return 'foreign';
    const cut = entry.indexOf('\n');
    const [key, value] = cut < 0 ? [entry, ''] : [entry.slice(0, cut), entry.slice(cut + 1)];
    const found = /^filter\.(.*)\.(?:clean|smudge|process)$/is.exec(key);
    if (found) names.add(found[1]!);
    if (key.toLowerCase() === 'extensions.objectformat') format = value.trim().toLowerCase();
    if (!values.has(key) || /^remote\./.test(key)) values.set(key, value);
  }
  const tree = emptyTrees[format];
  if (!tree || [...names].some(name => /[=\n\0]/.test(name))) throw new Error('Unusual settings');
  return { tree, format, values, extra: [...names].flatMap(name => ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`]) };
}

/** The address of a remote as the person may see it: no user name, password or token. */
export function shownRemote(url: string) {
  const value = url.trim();
  if (!value || value.length > 2048 || [...value].some(char => char.charCodeAt(0) < 32)) return null;
  let shown = value;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      shown = parsed.protocol + '//' + parsed.host + parsed.pathname;
    } catch { return null; }
  } else {
    // user@host:path, as ssh writes it.
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(value);
    if (scp) shown = scp[1] + ':' + scp[2];
  }
  return shown.length > 512 || credentialLiteral(shown) ? null : shown;
}
/**
 * Only the host of a remote, for an address whose path cannot be shown (it looks like a token): `https://host/…`,
 * `host:…`. Null when even the host cannot be shown.
 */
export function remoteHost(url: string) {
  const value = url.trim();
  if (!value || value.length > 2048 || [...value].some(char => char.charCodeAt(0) < 32)) return null;
  let shown: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      shown = parsed.host ? parsed.protocol + '//' + parsed.host + '/…' : undefined;
    } catch { return null; }
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(value);
    if (scp) shown = scp[1] + ':…';
  }
  return !shown || shown.length > 300 || credentialLiteral(shown) ? null : shown;
}

const languages: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', java: 'Java', kt: 'Kotlin', kts: 'Kotlin', go: 'Go', rs: 'Rust', rb: 'Ruby', php: 'PHP', cs: 'C#', swift: 'Swift',
  m: 'Objective-C', mm: 'Objective-C', c: 'C', h: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', scala: 'Scala', dart: 'Dart',
  ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', clj: 'Clojure', hs: 'Haskell', lua: 'Lua', pl: 'Perl', r: 'R', sql: 'SQL', sh: 'Shell',
  bash: 'Shell', zsh: 'Shell', vue: 'Vue', svelte: 'Svelte', html: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  groovy: 'Groovy', tf: 'HCL', zig: 'Zig', nim: 'Nim', fs: 'F#', ml: 'OCaml', jl: 'Julia',
};
const generated = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|out|target|Pods|\.yarn)\//;
/** The main languages of the repository, by how many of its tracked files are written in each. */
export function repositoryLanguages(paths: readonly string[]): RepositoryLanguage[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const path of paths) {
    if (generated.test(path) || /\.min\.[a-z]+$/.test(path)) continue;
    const extension = /\.([a-z0-9+]+)$/i.exec(path)?.[1]?.toLowerCase();
    const language = extension && languages[extension];
    if (!language) continue;
    counts.set(language, (counts.get(language) ?? 0) + 1);
    total++;
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5)
    .map(([name, count]) => ({ name, share: Math.round(count / total * 1000) / 1000 })).filter(item => item.share >= 0.01);
}
function changes(text: string): { files: ChangedFile[]; truncated: boolean } {
  const files: ChangedFile[] = [];
  let truncated = false;
  for (const entry of text.split('\0')) {
    if (entry.length < 4) continue;
    const [x, y, path] = [entry[0]!, entry[1]!, entry.slice(3)];
    if (!path || path.length > 4096) continue;
    if (files.length === 500) { truncated = true; break; }
    const status = x === '?' || x === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'T' || y === 'T' ? 'typechange' : 'modified';
    files.push({ path, status, binary: false });
  }
  return { files, truncated };
}

/**
 * A repository of the picked folder, ready to be read with git: every check above passed, and git itself names the very
 * Git folders that were checked. `writable`: Flow's own folders the sandboxed git may also write (S7-11).
 */
export async function personRepository(root: string, place: string, quiet: string, flow?: string, writable: readonly string[] = []) {
  const path = place ? join(root, place) : root;
  const name = (basename(path) || '/').slice(0, 255);
  // Each folder on the way is a real folder of the picked one: nothing a link put in between.
  if (relative(root, path).split(sep).includes('..') || (flow && inside(path, flow)) || await realpath(path).catch(() => '') !== path ||
      !(await lstat(path).catch(() => undefined))?.isDirectory()) return { ok: false as const, name, reason: 'missing' as const };
  const found = await gitFolder(root, path, flow);
  if (found === 'missing' || found === 'foreign') return { ok: false as const, name, reason: found };
  try {
    const where = await jail(root, quiet, flow, writable);
    if (!where) return { ok: false as const, name, reason: 'git' as const };
    const read = await settings(gitFor(path, found.dir, quiet, where), path, root, flow);
    if (read === 'foreign') return { ok: false as const, name, reason: 'foreign' as const };
    const git = gitFor(path, found.dir, quiet, where, read.extra, read.tree);
    const [named, shared] = (await git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).text.split('\n');
    if (await realpath(named ?? '').catch(() => '') !== found.dir || await realpath(shared ?? '').catch(() => '') !== found.common)
      return { ok: false as const, name, reason: 'foreign' as const };
    // A bundle of a large repository takes longer than a look at it.
    const slow = gitFor(path, found.dir, quiet, where, read.extra, read.tree, { timeout: 300_000 });
    return { ok: true as const, name, path, dir: found.dir, common: found.common, where, settings: read, git, slow };
  } catch { return { ok: false as const, name, reason: 'git' as const }; }
}
/** The remotes of the repository's settings: origin first. */
export function remotesOf(values: ReadonlyMap<string, string>) {
  const remotes = [...values].flatMap(([key, url]) => /^remote\..+\.url$/.test(key) ? [{ key, url }] : []);
  return [...remotes.filter(item => item.key === 'remote.origin.url'), ...remotes.filter(item => item.key !== 'remote.origin.url')];
}

/** What the person sees of a repository of the folder: its branch, last commit, changes, remote and languages. */
export async function localRepository(root: string, place: string, quiet: string, shown: string, flow?: string): Promise<LocalRepository> {
  const opened = await personRepository(root, place, quiet, flow);
  const { name } = opened;
  if (!opened.ok) return { state: 'unavailable', name, reason: opened.reason };
  const { git } = opened;
  try {
    const branch = await git(['symbolic-ref', '-q', '--short', 'HEAD']);
    const verified = await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    let head: Extract<LocalRepository, { state: 'ready' }>['head'] = null;
    if (verified.code === 0) {
      const [id, subject, author, date] = (await git(['log', '-1', '--no-show-signature', '--no-mailmap', '--format=%H%x00%s%x00%an%x00%cI', 'HEAD'])).text.trim().split('\0');
      if (id && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) head = { id, subject: (subject ?? '').slice(0, 300), author: (author ?? '').slice(0, 200), date: date ?? '' };
    }
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all', '--no-renames'], 4_194_304)
      .catch(() => undefined);
    const remotes = (await git(['config', '--get-regexp', '-z', '^remote\\..*\\.url$'], 65_536)).text.split('\0').filter(Boolean)
      .map(line => { const at = line.indexOf('\n'); return { key: line.slice(0, at), url: line.slice(at + 1) }; });
    const origin = remotes.find(item => item.key === 'remote.origin.url') ?? remotes[0];
    const tracked = await git(['ls-files', '-z'], 8_388_608).catch(() => ({ text: '', code: 0 }));
    return {
      state: 'ready', name, place: shown,
      branch: branch.code === 0 && branch.text.trim() ? branch.text.trim().slice(0, 255) : null,
      head: head && !Number.isNaN(Date.parse(head.date)) ? head : null,
      // Changes git could not list are not shown as none.
      changes: status ? changes(status.text) : { files: [], truncated: true },
      remote: origin ? shownRemote(origin.url) : null,
      languages: repositoryLanguages(tracked.text.split('\0').filter(Boolean).slice(0, 100_000)),
    };
  } catch { return { state: 'unavailable', name, reason: 'git' }; }
}
