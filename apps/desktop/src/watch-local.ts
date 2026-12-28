import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, mkdir, open, opendir, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { oneLine, ReadRefused } from '@flow/integrations';
import { personRepository } from '@flow/engine';
import type { Storage } from '@flow/db';
import { appBundleId, computerAppName, readingText, type ObservationSubject, type ObservedFacts, type Reading } from '@flow/shared';
import { refusedFolder, type LocalFolderHandlers } from './local-folders';

// S8-10: a file, a folder or a repository of this computer as an observation reads it. Nothing is written there.
const largest = 10 * 1024 * 1024, entriesLimit = 2000;
const time = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z';

/** Why a chosen place may not be observed; undefined when it may. */
export async function refusedPlace(path: string, home: string) {
  const [flow, user] = await Promise.all([realpath(home), realpath(homedir()).catch(() => homedir())]);
  return refusedFolder(path, flow, user);
}
export function localPaths(home: string) {
  return async (path: string, type: 'file' | 'folder', shown: string, signal: AbortSignal): Promise<Reading> => {
    // The very place the person chose: nothing that a link put there since.
    const real = await realpath(path).catch(() => undefined);
    if (!real) throw new ReadRefused('gone');
    if (real !== path || await refusedPlace(path, home)) throw new ReadRefused('access');
    const stat = await lstat(path).catch(() => undefined);
    if (!stat || (type === 'file' ? !stat.isFile() : !stat.isDirectory())) throw new ReadRefused('gone');
    const title = basename(shown) || shown;
    try { return type === 'file' ? await file(path, title, signal) : await folder(path, title, signal); }
    catch (error) {
      if (error instanceof ReadRefused || signal.aborted) throw error;
      const code = (error as { code?: string }).code;
      throw new ReadRefused(code === 'EACCES' || code === 'EPERM' ? 'access' : code === 'ENOENT' || code === 'ELOOP' ? 'gone' : 'offline');
    }
  };
}
async function file(path: string, title: string, signal: AbortSignal): Promise<Reading> {
  const handle: FileHandle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ReadRefused('gone');
    const facts: ObservedFacts = { size: stat.size, changed: time(stat.mtimeMs) };
    // A large file is followed by its size and time; its text is not compared.
    if (stat.size > largest) return { title, text: '', facts };
    const hash = createHash('sha256');
    const parts: Buffer[] = [];
    let size = 0;
    // A stream made with a signal that is already aborted throws past everybody.
    signal.throwIfAborted();
    for await (const part of handle.createReadStream({ autoClose: false, end: largest, signal })) {
      hash.update(part as Buffer);
      if (size < readingText * 4) parts.push(part as Buffer);
      size += (part as Buffer).length;
    }
    const start = Buffer.concat(parts);
    const text = start.includes(0) ? '' : start.toString('utf8').replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, ' ').slice(0, readingText);
    return { title, text, facts: { size, digest: hash.digest('hex') } };
  } finally { await handle.close(); }
}
async function folder(path: string, title: string, signal: AbortSignal): Promise<Reading> {
  const lines: string[] = [];
  let entries = 0;
  for await (const entry of await opendir(path)) {
    signal.throwIfAborted();
    entries++;
    if (lines.length >= entriesLimit) continue;
    const stat = await lstat(join(path, entry.name)).catch(() => undefined);
    if (!stat) continue;
    lines.push(oneLine(entry.name, 255) + (stat.isDirectory() ? '/' : ' · ' + stat.size + ' · ' + time(stat.mtimeMs)));
  }
  lines.sort((a, b) => a < b ? -1 : 1);
  return { title, text: lines.join('\n').slice(0, readingText), facts: { entries, digest: createHash('sha256').update(lines.join('\n')).digest('hex') } };
}

type RepositorySubject = Extract<ObservationSubject, { kind: 'repository' }>;
export interface LocalRepositories { db: Pick<Storage, 'branches'>; home: string; folders: Pick<LocalFolderHandlers, 'find' | 'inspection'>; open: OpenCode }
type Known = ReturnType<Storage['branches']['find']>;
/** S7-10: whether the code there may still go to Codex: the flag is off and the very repository it was turned off for is there. */
export type OpenCode = (repository: NonNullable<Known>) => Promise<boolean>;
const closedAt = async (known: Known, open: OpenCode) => !known || known.perimeter || !await open(known).catch(() => false);
/**
 * Whether the code of the repository stays inside: then nothing of it goes to Codex. A repository the person never opened
 * in «Поток» is closed until they say otherwise.
 */
export async function repositoryPerimeter({ db, folders, open }: LocalRepositories, { folder, node }: RepositorySubject) {
  const found = await folders.find(folder, node).catch(() => undefined);
  return !found || closedAt(db.branches.find(folder, found.place), open);
}
/** The same for a file or a folder: whether it lies in a repository whose code stays inside, or in one nobody was asked about. */
export async function placePerimeter({ db, open }: { db: Pick<Storage, 'branches' | 'folders'>; open: OpenCode }, path: string) {
  let root = path;
  while (!await lstat(join(root, '.git')).then(() => true, () => false)) {
    if (dirname(root) === root) return false;
    root = dirname(root);
  }
  const known = db.folders.list().flatMap(folder => {
    const place = relative(folder.path, root);
    return place === '..' || place.startsWith('../') ? [] : [db.branches.find(folder.id, place)];
  });
  for (const repository of known) if (await closedAt(repository, open)) return true;
  return !known.length;
}
/** Its branches as git has them on this computer: what is on the server is as old as the person's last fetch. */
export function localRepositories(options: Pick<LocalRepositories, 'folders'>) {
  return async ({ folder, node, branch }: RepositorySubject): Promise<Reading> => {
    const found = await options.folders.find(folder, node).catch(() => undefined);
    if (!found) throw new ReadRefused('gone');
    const quiet = join(found.flow, 'workspace', 'git-home');
    await mkdir(quiet, { recursive: true, mode: 0o700 });
    return options.folders.inspection(async () => {
      const opened = await personRepository(found.root, found.place, quiet, found.flow);
      if (!opened.ok) throw new ReadRefused(opened.reason === 'missing' ? 'gone' : opened.reason === 'foreign' ? 'access' : 'unsupported');
      const { git } = opened;
      const format = '--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)';
      const parse = (text: string) => text.split('\n').filter(Boolean).map(line => {
        const [ref = '', commit = '', date = '', author = '', subject = ''] = line.split('\0');
        const name = ref.replace(/^refs\/(?:heads|remotes)\//, '');
        return { name, commit, line: [name, commit.slice(0, 12), date.slice(0, 10), oneLine(author, 100), oneLine(subject, 200)].filter(Boolean).join(' · ') };
      });
      if (branch) {
        const row = parse((await git(['for-each-ref', format, 'refs/heads/' + branch, 'refs/remotes/' + branch])).text).find(item => item.name === branch);
        if (!row) throw new ReadRefused('gone');
        return { title: found.name + ', ветка ' + branch, text: row.line, facts: { commit: row.commit } };
      }
      const rows = parse((await git(['for-each-ref', '--count=500', '--sort=-committerdate', format, 'refs/heads'], 4_194_304)).text);
      const head = await git(['symbolic-ref', '-q', '--short', 'HEAD']);
      const current = head.code === 0 ? head.text.trim().slice(0, 255) : '';
      // Any commit in any branch is a change: the list of them all is compared, not only the last one.
      const digest = createHash('sha256').update(rows.map(row => row.name + row.commit).sort().join('\n')).digest('hex');
      const facts: ObservedFacts = { ...(current && { branch: current }), branches: rows.length, digest };
      return { title: found.name, text: [...current ? ['Ветка: ' + current] : [], ...rows.map(row => row.line)].join('\n').slice(0, readingText), facts };
    });
  };
}
/** What the person sees of a chosen path: their home folder as «~». */
export async function shownPath(path: string) {
  const user = await realpath(homedir()).catch(() => homedir());
  return (path === user ? '~' : dirname(path) === '/' || !path.startsWith(user + '/') ? path : '~' + path.slice(user.length))
    .replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '\uFFFD').slice(0, 1024);
}
/** What macOS calls the program at this place, and the id it is allowed or closed by. */
export async function programAt(path: string) {
  const real = await realpath(path).catch(() => undefined);
  if (!real?.endsWith('.app')) return undefined;
  const ask = (command: string, args: string[]) => promisify(execFile)(command, args, { timeout: 5000, maxBuffer: 65_536 }).then(({ stdout }) => stdout.trim(), () => '');
  const [id, shown] = await Promise.all([
    ask('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(real, 'Contents/Info.plist')]),
    ask('/usr/bin/mdls', ['-raw', '-name', 'kMDItemDisplayName', real]),
  ]);
  const bundle = appBundleId.safeParse(id), own = basename(real, '.app');
  const name = computerAppName.safeParse(shown && shown !== '(null)' ? shown.replace(/\.app$/, '') : own);
  return bundle.success ? { bundle: bundle.data, name: name.data ?? bundle.data.slice(0, 100) } : undefined;
}
