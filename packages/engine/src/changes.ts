import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { changedFile, gitPath, runId, workspaceLocation, type ChangedFile, type FileDiff, type WorkspaceLocation } from '@flow/shared';
import { cloneFormat, emptyTrees, findGit, gitFor, type Git } from './local-repos.js';

/** The longest diff of one file the window shows; a longer one is named, not read. */
export const maxFileDiff = 262_144;
const maxFiles = 500;
/** A new file larger than this is not read for its lines. */
const maxNewFile = 1_048_576;

/** Where a run keeps its working copy, when Flow registered it as a git worktree of one of its clones. */
export async function runWorkingCopy(home: string, workspace: WorkspaceLocation, run: string) {
  const root = join(await realpath(home), workspaceLocation.parse(workspace));
  const path = join(root, 'worktrees', runId.parse(run));
  const tree = await lstat(path).catch(() => undefined);
  if (!tree?.isDirectory() || await realpath(path) !== path) return;
  const repos = join(root, 'repos');
  for (const name of await readdir(repos).catch(() => [])) {
    // The registration lives in Flow's clone, out of the agent's reach; the .git file in the worktree is not read.
    const dir = join(repos, name, '.git', 'worktrees', run);
    const info = await lstat(dir).catch(() => undefined);
    if (!info?.isDirectory() || await realpath(dir) !== dir) continue;
    const back = await readFile(join(dir, 'gitdir'), 'utf8').catch(() => '');
    if (back.trim() === join(path, '.git')) return { path, dir, quiet: await quietHome(root) };
  }
}
async function quietHome(root: string) {
  const quiet = join(root, 'git-home');
  await mkdir(quiet, { recursive: true, mode: 0o700 });
  return quiet;
}
export type WorkingCopy = { path: string; dir: string; quiet: string;
  /** S8-12: the person's own repository, read by its sandboxed git; `base` is what its files are compared with. */
  person?: { git: Git; base: string; format: string } };

/**
 * git on Flow's own copy, without the user's settings, hooks, programs from the working copy or a pager. A .gitattributes
 * in it could ask for a filter the clone defines, and git would run it to compare the files with HEAD: attributes come
 * from the empty tree instead (git 2.42 or newer; an older git refuses), the one of the clone's object format (S8-12).
 */
async function reader(copy: WorkingCopy) {
  if (copy.person) return copy.person;
  const [program, format] = [await findGit(), await cloneFormat(copy.dir)];
  if (!program) throw new Error('git failed');
  return { git: gitFor(copy.path, copy.dir, copy.quiet, { program }, [], emptyTrees[format]), base: 'HEAD', format };
}
async function git(copy: WorkingCopy, args: string[], maxBuffer = maxFileDiff * 2) {
  const { git: run } = await reader(copy);
  try {
    const { text, code } = await run(args, maxBuffer);
    if (code !== 0) throw new Error('git failed');
    return { text, full: true };
  } catch (error) {
    if ((error as Error).message === 'git output too large') return { text: '', full: false };
    throw error;
  }
}
/** The prefixes are named: a repository's settings may leave them out or change them. */
export const diffFlags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/'];
export const literal = (path: string) => ':(literal)' + path;

type NewFile = { kind: 'link'; bytes: Buffer } | { kind: 'file'; bytes: Buffer; executable: boolean } | { kind: 'large' };
/**
 * A file git does not track yet. The agent may still be writing in the working copy, so the file is opened without
 * following a link or waiting on a pipe, and kept only when the path still leads to that very file inside the copy.
 */
async function readNew(copy: WorkingCopy, path: string): Promise<NewFile | undefined> {
  const full = join(copy.path, path);
  const inside = async () => (await realpath(dirname(full)).catch(() => '')).concat(sep).startsWith(copy.path + sep);
  if (!await inside()) return;
  const info = await lstat(full).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    const bytes = Buffer.from(await readlink(full, { encoding: 'buffer' }).catch(() => Buffer.alloc(0)));
    return bytes.length && await inside() ? { kind: 'link', bytes } : undefined;
  }
  if (!info?.isFile()) return;
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return;
  try {
    const opened = await handle.stat();
    const again = await lstat(full).catch(() => undefined);
    if (!opened.isFile() || opened.nlink !== 1 || !again || again.ino !== opened.ino || again.dev !== opened.dev || !await inside()) return;
    if (opened.size > maxNewFile) return { kind: 'large' };
    const bytes = Buffer.alloc(maxNewFile + 1);
    let length = 0;
    for (let read = 1; read && length < bytes.length; length += read) ({ bytesRead: read } = await handle.read(bytes, length, bytes.length - length, length));
    if (length > maxNewFile) return { kind: 'large' };
    return { kind: 'file', bytes: bytes.subarray(0, length), executable: (opened.mode & 0o100) !== 0 };
  } finally { await handle.close(); }
}
// git calls a file binary when its first 8000 bytes hold a zero byte.
const isBinary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);
const lineCount = (bytes: Buffer) => bytes.length ? bytes.toString('utf8').split('\n').length - (bytes.at(-1) === 10 ? 1 : 0) : 0;
async function untracked(copy: WorkingCopy, path: string): Promise<ChangedFile | undefined> {
  const file = await readNew(copy, path);
  if (!file) return;
  if (file.kind === 'large') return { path, status: 'added', binary: false, large: true };
  if (isBinary(file.bytes)) return { path, status: 'added', binary: true };
  return { path, status: 'added', binary: false, added: lineCount(file.bytes), removed: 0 };
}
/** What `git diff` prints for a new file, built from the bytes already read: git is not sent after the path again. */
export function newFileDiff(path: string, file: Extract<NewFile, { bytes: Buffer }>, format = 'sha1') {
  const mode = file.kind === 'link' ? '120000' : file.executable ? '100755' : '100644';
  const blob = createHash(format).update('blob ' + file.bytes.length + '\0').update(file.bytes).digest('hex').slice(0, 7);
  const quote = (name: string) => /["\\\t\n]/.test(name) ? '"' + name.replace(/[\\"]/g, '\\$&').replace(/\t/g, '\\t').replace(/\n/g, '\\n') + '"' : name;
  const head = 'diff --git ' + quote('a/' + path) + ' ' + quote('b/' + path) + '\nnew file mode ' + mode + '\nindex 0000000..' + blob + '\n';
  if (!file.bytes.length) return head;
  const text = file.bytes.toString('utf8');
  const lines = text.split('\n');
  const ended = text.endsWith('\n');
  if (ended) lines.pop();
  return head + '--- /dev/null\n+++ ' + quote('b/' + path) + (path.includes(' ') ? '\t' : '') + '\n@@ -0,0 +' + (lines.length === 1 ? '1' : '1,' + lines.length) + ' @@\n' +
    lines.map(line => '+' + line + '\n').join('') + (ended ? '' : '\\ No newline at end of file\n');
}

/** What changed in a working copy against its HEAD: `git diff HEAD` and the files git does not track yet; `only`: at one path. */
export async function workingChanges(copy: WorkingCopy, only?: string) {
  const { base } = await reader(copy);
  const at = only === undefined ? [] : [literal(only)];
  const status = new Map<string, ChangedFile['status']>();
  // An answer git could not fit in the buffer is incomplete, and the list says so instead of looking empty.
  let partial = false;
  const listed = async (args: string[]) => {
    const { text, full } = await git(copy, args, 4 * 1024 * 1024);
    if (!full) partial = true;
    return text.split('\0');
  };
  const names = await listed([...diffFlags, '--name-status', '-z', base, '--', ...at]);
  for (let index = 0; index + 1 < names.length; index += 2) {
    const kind = names[index];
    status.set(names[index + 1]!, kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : kind === 'T' ? 'typechange' : 'modified');
  }
  const files: ChangedFile[] = [];
  for (const row of await listed([...diffFlags, '--numstat', '-z', base, '--', ...at])) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(row);
    if (!match) continue;
    const [, added, removed, path] = match;
    const binary = added === '-';
    files.push(changedFile.parse({ path, status: status.get(path!) ?? 'modified', binary, ...(!binary && { added: Number(added), removed: Number(removed) }) }));
  }
  // A nested repository shows as a folder and is not entered: its settings could name a program. It is listed, so that
  // the person sees it, as one Flow's commit leaves out (commitBranch).
  const others = (await listed(['ls-files', '--others', '--exclude-standard', '-z', '--', ...at])).filter(Boolean);
  for (const path of others.slice(0, maxFiles)) {
    const file = path.endsWith('/') ? { path: path.slice(0, -1), status: 'added' as const, binary: false, nested: true as const } : await untracked(copy, path);
    if (file?.path) files.push(changedFile.parse(file));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files: files.slice(0, maxFiles), truncated: partial || files.length > maxFiles || others.length > maxFiles };
}

/** Every file of a working copy apart from the ones git is told to ignore, as git names them. */
export async function workingFiles(copy: WorkingCopy) {
  const { text, full } = await git(copy, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 67_108_864);
  if (!full) throw new Error('git output too large');
  return [...new Set(text.split('\0'))];
}

/** The diff of one listed file, as `git diff HEAD` shows it, or why it is not shown. */
export async function workingDiff(copy: WorkingCopy, path: string): Promise<FileDiff> {
  if (!gitPath.safeParse(path).success) throw new Error('Unknown file');
  const { files } = await workingChanges(copy, path);
  const file = files.find(item => item.path === path);
  if (!file || file.nested) throw new Error('Unknown file');
  if (file.binary) return { kind: 'binary' };
  if (file.large) return { kind: 'large' };
  const tracked = file.status !== 'added' || (await git(copy, ['ls-files', '-z', '--', literal(path)])).text !== '';
  if (!tracked) {
    const read = await readNew(copy, path);
    if (!read) throw new Error('Unknown file');
    if (read.kind === 'large') return { kind: 'large' };
    if (isBinary(read.bytes)) return { kind: 'binary' };
    const text = newFileDiff(path, read, (await reader(copy)).format);
    return text.length > maxFileDiff ? { kind: 'large' } : { kind: 'text', text };
  }
  // git itself does not follow a link in a leading folder of a tracked path: such a file counts as deleted.
  const { text, full } = await git(copy, [...diffFlags, (await reader(copy)).base, '--', literal(path)]);
  return !full || text.length > maxFileDiff ? { kind: 'large' } : { kind: 'text', text };
}
