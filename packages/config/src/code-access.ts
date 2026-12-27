import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

/** The Codex permission profile of a thread or a command that works on a repository's code. */
export const codeProfile = 'flow-code';
export type CodeFiles = Record<string, string | Record<string, string>>;

/**
 * What build tools read from the home folder: programs and package caches, never settings files with
 * tokens such as ~/.npmrc, ~/.cargo/credentials.toml, ~/.m2/settings.xml or ~/.gradle/gradle.properties.
 */
// No go/src: in the old GOPATH layout it holds the person's own repositories (S7-10); modules live in go/pkg.
const toolchains = ['.nvm', '.volta', '.fnm', '.asdf', '.nodenv', '.pyenv', '.rbenv', '.rvm', '.sdkman', '.jenv', '.goenv', '.rustup', '.bun/bin',
  '.bun/install', '.deno/bin', 'go/bin', 'go/pkg', '.cargo/bin', '.cargo/env', '.cargo/registry', '.cargo/git', '.m2/repository', '.m2/wrapper',
  '.gradle/caches', '.gradle/wrapper', '.local/bin', '.local/share/mise', '.local/share/pnpm', '.local/share/uv', '.local/share/fnm', '.local/share/nvm',
  '.cache/node', '.cache/pnpm', '.cache/uv', '.cache/ms-playwright', 'Library/pnpm', 'Library/Application Support/fnm', 'Library/Caches/ms-playwright',
  'Library/Caches/pnpm', 'Library/Caches/node', 'Library/Android/sdk'];
const inside = (root: string, path: string) => {
  const step = relative(root, path);
  return !step || (!step.startsWith('..' + sep) && step !== '..' && !isAbsolute(step));
};
const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };

/**
 * The macOS sandbox takes about 1500 rules and then refuses to start any program (S8-15). A temporary folder may hold many
 * thousands of entries, so a crowded folder is closed by how the names begin. A later file that begins like one of them is closed too.
 */
const crowded = 100;
const special = /[*?[\]{}\\]/;
/** The shortest beginnings that take in every one of `names` and none of `kept`; `whole`: a name that a kept one goes on from. */
function beginnings(names: readonly string[], kept: readonly string[], start = ''): { start: string; whole?: true }[] {
  // A sign that `deny` writes as `?` stands for any other: «b[» would close «bin» too.
  const takes = (name: string) => name.length >= start.length && [...Array(start.length).keys()].every(at => special.test(start[at]!) || start[at] === name[at]);
  if (start && !kept.some(takes)) return [{ start }];
  const next = new Map<string, string[]>();
  for (const name of names) {
    const [char = ''] = name.slice(start.length);
    next.set(char, [...next.get(char) ?? [], name]);
  }
  return [...next].flatMap(([char, group]) => char ? beginnings(group, kept, start + char) : [{ start, whole: true as const }]);
}

/**
 * S6-15: the built-in Codex sandbox modes read the whole disk, so text injected through an error could make
 * an agent print another repository, the mail in runtime.db or an SSH key into its thread. Here everything
 * personal is closed: each entry of the home folder and of FLOW_HOME except build tools and `allow`. The
 * entries are named one by one, because Node resolves paths through every parent folder and stops when it
 * may not look at one. Computed for each thread; a file made later in the home folder is not covered.
 */
export function codeFiles({ home, allow, temp, path = process.env.PATH ?? '', user = homedir(), closed = [] }:
  /** `temp`: the thread may write, in its folder and in this one. Shared temporary folders stay closed for
   * writing: programs outside the sandbox keep compiled code there. `closed`: the person's folders of repositories
   * (S7-10); one outside the home folder would be readable otherwise. */
  { home: string; allow: readonly string[]; temp?: string; path?: string; user?: string; closed?: readonly string[] }): CodeFiles {
  const [root, person] = [realpathSync(home), realpathSync(user)];
  const own = temp === undefined ? allow : [...allow, temp];
  const open = [...own, ...toolchains.map(name => join(person, name)), ...path.split(':').filter(isAbsolute)]
    .flatMap(item => { const found = real(item); return found && found !== person && !inside(found, root) && !inside(found, person) ? [found] : []; });
  // A worktree must exist: a profile without it would refuse the thread's own folder.
  for (const item of own) if (!open.includes(realpathSync(item))) throw new Error('Unexpected code folder');
  const files: CodeFiles = { ':root': 'read', '/Volumes': 'deny' };
  function deny(path: string, folder: boolean, any = '') {
    // `[`, `*` and the like would make the entry a pattern: `?` matches the same name and is one on purpose.
    const pattern = path.replace(new RegExp(special, 'g'), '?') + any;
    files[pattern] = 'deny';
    // A plain path closes a whole folder, a pattern only what it matches.
    if (pattern !== path && folder) files[pattern + '/**'] = 'deny';
  }
  function close(folder: string) {
    const named: { name: string; folder: boolean }[] = [], kept = ['xcrun_db'];
    for (const name of readdirSync(folder)) {
      const entry = join(folder, name);
      if (name.startsWith('xcrun_db')) continue;
      if (open.some(item => inside(item, entry))) { kept.push(name); continue; }
      const info = lstatSync(entry, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isDirectory() && open.some(item => inside(entry, item))) { kept.push(name); close(entry); continue; }
      named.push({ name, folder: info.isDirectory() });
    }
    if (named.length <= crowded) for (const item of named) deny(join(folder, item.name), item.folder);
    // Not `join`: it would take the beginning «.» for the folder itself.
    else for (const { start, whole } of beginnings(named.map(item => item.name), kept)) deny(folder + sep + start, true, whole ? '' : '*');
  }
  close(person);
  if (!inside(person, root)) close(root);
  // What other programs of the person keep there, such as opened attachments. Apple's tools look up their paths in xcrun_db.
  const shared = real(tmpdir());
  if (shared && !inside(person, shared) && !inside(root, shared)) close(shared);
  // A link in the home folder leads elsewhere: close what it leads to, unless it holds system files or tools.
  for (const name of readdirSync(person)) {
    if (!lstatSync(join(person, name), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    const target = real(join(person, name));
    if (target && !inside(target, root) && !inside(target, person) && !inside(person, target) && !['/usr', '/opt', '/bin', '/sbin', '/System', '/Library', '/Applications', '/private/tmp', '/private/var']
      .some(place => inside(place, target) || inside(target, place)) && !open.some(item => inside(item, target) || inside(target, item))) files[target] = 'deny';
  }
  // The person's folders of repositories. Only the thread's own folders keep one open; one that holds a tool, a PATH
  // entry or the thread's folder is closed entry by entry like the home folder, and one inside a tool is closed whole.
  for (const item of closed) {
    const found = real(item);
    if (!found || own.some(place => { const at = real(place); return at !== undefined && inside(at, found); })) continue;
    if (!open.some(place => inside(place, found)) && open.some(place => place !== found && inside(found, place))) { close(found); continue; }
    const pattern = found.replace(/[*?[\]{}\\]/g, '?');
    files[pattern] = 'deny';
    if (pattern !== found) files[pattern + '/**'] = 'deny';
  }
  if (temp !== undefined) files[realpathSync(temp)] = 'write';
  files[':workspace_roots'] = { '.': temp === undefined ? 'read' : 'write' };
  return files;
}

/**
 * Of the person's folders of repositories, the ones a code thread's rules must name: those outside the home folder,
 * and those inside a build tool's folder there, which stays open otherwise. The rest are closed with the home folder
 * already, and their paths stay out of Codex settings.
 */
export function closedFolders(paths: readonly string[], { user = homedir(), path = process.env.PATH ?? '' }: { user?: string; path?: string } = {}) {
  const person = real(user) ?? user;
  const tools = [...toolchains.map(name => join(person, name)), ...path.split(':').filter(isAbsolute)]
    .flatMap(item => { const found = real(item); return found && inside(person, found) && found !== person ? [found] : []; });
  return paths.filter(item => { const found = real(item) ?? item; return !inside(person, found) || tools.some(tool => inside(tool, found)); });
}

/** Settings files that hold tokens are closed, so tools are told not to look for them. */
export const codeEnvironment = (temp?: string) => ({ GIT_CONFIG_GLOBAL: '/dev/null', NPM_CONFIG_USERCONFIG: '/dev/null',
  ...(temp !== undefined && { TMPDIR: temp }) });

/** The same profile for `codex sandbox`, as command line settings. */
export function codeProfileArguments(files: CodeFiles) {
  const table = (value: CodeFiles[string]): string => typeof value === 'string' ? JSON.stringify(value) :
    '{' + Object.entries(value).map(([key, item]) => JSON.stringify(key) + '=' + JSON.stringify(item)).join(',') + '}';
  return ['-c', 'permissions.' + codeProfile + '.filesystem={' + Object.entries(files).map(([key, value]) => JSON.stringify(key) + '=' + table(value)).join(',') + '}',
    '-P', codeProfile];
}
