import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, sep } from 'node:path';
import type { BrowserWindow, Dialog } from 'electron';
import type { Storage } from '@flow/db';
import { folderIdentity, localRepository, personRepository, viewReason, ViewRefused, walkFolder, type FolderWalk, type FoundRepository, type OpenRepository } from '@flow/engine';
import {
  localFolderAdded, localFolderConfirmed, localFolders, localRepository as localRepositorySchema,
  type FolderRefusal, type LocalFolder, type LocalFolderAdded, type LocalFolderConfirmed, type LocalFolders, type LocalRepository, type ViewAnswer,
} from '@flow/shared';
import { inspections, type Inspection, type Look } from './inspections';

// S7-10: the person's folders of repositories. The core opens the system window, keeps the real path it gives and
// walks that folder only while it is still that folder. The interface gets names and opaque ids; nothing of these
// repositories reaches Codex: no thread opens them, no fact or memory names them.

interface Options {
  db: Pick<Storage, 'folders' | 'branches'>;
  /** Flow's folder: never added, never walked. */
  home: string;
  owner: (generation: number) => string | undefined;
  window: () => BrowserWindow | undefined;
  /** Looked up on each call, so that a test can answer the window in its place. */
  dialog: () => Pick<Dialog, 'showOpenDialog'>;
  user?: string;
}
type Session = { generation: number };
export type NodeRef = Session & { folder: string; node: string };

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
/** The disk, the system and the folders that hold everyone's homes or disks: not a folder of repositories. */
const whole = ['/Users', '/Volumes', '/private', '/private/var', '/home', '/mnt', '/media'];
const system = ['/System', '/usr', '/bin', '/sbin', '/dev', '/etc', '/private/etc', '/Library', '/cores', '/private/var/db', '/proc', '/sys', '/boot'];
/**
 * `user`: the person's real home folder. Its Library holds other apps' data, and a hidden folder in it holds a tool's
 * settings: the person's own Codex home among them, which Flow never reads.
 */
export function refusedFolder(path: string, flow: string, user?: string): FolderRefusal | undefined {
  if (path === parse(path).root || whole.includes(path) || system.some(place => inside(path, place))) return 'system';
  if (inside(path, flow)) return 'flow';
  if (user && inside(path, user) && path !== user) {
    const first = path.slice(user.length + 1).split(sep)[0]!;
    if (first === 'Library' || first.startsWith('.')) return 'system';
  }
  return undefined;
}

/** Folders the person may add, but not walked: other apps' data in the home folder's Library. */
const notWalked = (user: string) => [join(user, 'Library')];
const walkLimit = 12_000;
/** How long a repository that passed its checks is read again without them: one screen asks for many views of it. */
const openedFor = 30_000, openedMost = 8;

export function localFolderHandlers(options: Options) {
  const { db } = options;
  const user = options.user ?? homedir();
  const walks = new Map<string, { identity: string; walk: Promise<FolderWalk>; running: boolean }>();
  let flow: string | undefined, person: string | undefined;
  const flowHome = async () => flow ??= await realpath(options.home);
  const personal = async () => person ??= await realpath(user).catch(() => user);
  const inspection = inspections(2);
  /** Work that may take minutes in a large repository: counting it, or a bundle of it. The screen does not wait behind it. */
  const long = inspections(2);
  let asked = 0;
  const asks = (view: string, input: NodeRef): Look => ({ view, of: JSON.stringify(input), order: ++asked });
  const shown = (path: string) => inside(path, user) && path !== user ? '~' + path.slice(user.length) : path;
  function session({ generation }: Session) {
    if (!options.owner(generation)) throw new Error('Repositories unavailable');
  }

  /** The folder, if it is still the very one the person picked; walked once until they ask for a new walk. */
  async function current(id: string, fresh = false) {
    const row = db.folders.get(id);
    if (!row) throw new Error('Unknown folder');
    const now = await folderIdentity(row.path);
    if (!now || now.digest !== row.identity) {
      walks.delete(id);
      return { row, walk: undefined };
    }
    const avoid = [await flowHome(), ...notWalked(await personal())];
    // No await from here to the new entry: calls at the same time find the walk the first one started.
    let entry = walks.get(id);
    // A walk of this folder that is still running is the fresh one: no second walk starts beside it.
    if ((fresh && !entry?.running) || !entry || entry.identity !== now.digest) {
      const walk = walkFolder(row.path, now.device, avoid);
      const started = { identity: now.digest, walk, running: true };
      entry = started;
      walks.set(id, started);
      walk.then(() => { started.running = false; }, () => { if (walks.get(id) === started) walks.delete(id); });
    }
    return { row, walk: await entry.walk };
  }
  async function view(id: string, fresh = false): Promise<LocalFolder> {
    const row = db.folders.get(id);
    if (!row) throw new Error('Unknown folder');
    // A folder on a disk that stopped answering does not hold up the others.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(done => { timer = setTimeout(done, walkLimit, undefined); });
    const walk = await Promise.race([current(id, fresh).then(found => found.walk), late]).finally(() => clearTimeout(timer));
    const name = (basename(row.path) || row.path).slice(0, 255);
    if (!walk) return { id, name, place: shown(row.path), state: 'missing', nodes: [], repositories: 0, truncated: false,
      skipped: { links: 0, modules: 0, devices: 0 } };
    return { id, name, place: shown(row.path), state: 'ready', nodes: walk.nodes, repositories: walk.repositories,
      truncated: walk.truncated, skipped: walk.skipped };
  }
  async function list(): Promise<LocalFolders> {
    const rows = db.folders.list();
    for (const id of walks.keys()) if (!rows.some(row => row.id === id)) walks.delete(id);
    return localFolders.parse({ folders: await Promise.all(rows.map(row => view(row.id))) });
  }

  async function add(input: Session): Promise<LocalFolderAdded> {
    session(input);
    const window = options.window();
    if (!window) throw new Error('No window');
    const chosen = await options.dialog().showOpenDialog(window, {
      title: 'Папка с репозиториями', buttonLabel: 'Добавить', properties: ['openDirectory', 'dontAddToRecent'],
    });
    // The person may have signed out while the window was open.
    session(input);
    const picked = chosen.canceled ? undefined : chosen.filePaths[0];
    if (!picked) return localFolderAdded.parse(await list());
    const answer = async (refused: FolderRefusal) => localFolderAdded.parse({ ...await list(), refused });
    const path = await realpath(picked).catch(() => undefined);
    const identity = path && await folderIdentity(path);
    if (!path || !identity) return answer('unreadable');
    const refused = refusedFolder(path, await flowHome(), await personal());
    if (refused) return answer(refused);
    const result = db.folders.add(path, identity.digest);
    if ('refused' in result) return answer(result.refused);
    return localFolderAdded.parse({ ...await list(), added: result.id });
  }
  /**
   * The person points at a missing folder again: a disk connected anew has another device number, a restored folder
   * another inode. Only the same path is taken, and only from the system window: what stands there now may be another
   * folder, so Flow never takes it by itself. `sealed` gets the repositories whose perimeter is on again.
   */
  async function confirm(input: Session & { folder: string }, sealed: (repositories: string[]) => void): Promise<LocalFolderConfirmed> {
    session(input);
    const row = db.folders.get(input.folder);
    if (!row) throw new Error('Unknown folder');
    const window = options.window();
    if (!window) throw new Error('No window');
    const chosen = await options.dialog().showOpenDialog(window, {
      title: 'Указать папку заново', buttonLabel: 'Указать', defaultPath: dirname(row.path), properties: ['openDirectory', 'dontAddToRecent'],
    });
    session(input);
    const picked = chosen.canceled ? undefined : chosen.filePaths[0];
    if (!picked) return localFolderConfirmed.parse(await list());
    const answer = async (refused: FolderRefusal) => localFolderConfirmed.parse({ ...await list(), refused });
    const path = await realpath(picked).catch(() => undefined);
    if (!path) return answer('unreadable');
    if (path !== row.path) return answer('different');
    const refused = refusedFolder(path, await flowHome(), await personal());
    if (refused) return answer(refused);
    const identity = await folderIdentity(path);
    if (!identity) return answer('unreadable');
    session(input);
    // The very folder the person picked first is back: nothing to confirm, its settings stay.
    const changed = identity.digest !== row.identity;
    if (changed) {
      const repositories = db.folders.confirm(row, identity.digest);
      if (!repositories) throw new Error('Folder changed');
      sealed(repositories);
    }
    walks.delete(row.id);
    // Nor is a repository opened a moment ago read on: another one may stand there.
    forget(row.id);
    return localFolderConfirmed.parse({ ...await list(), ...changed && { confirmed: true } });
  }
  /** S7-11: the repository a node of a tree names, while its folder is still the one the person picked. */
  async function locate(input: NodeRef) {
    session(input);
    return find(input.folder, input.node);
  }
  async function find(folder: string, id: string) {
    const { row, walk } = await current(folder);
    const place = walk?.places.get(id);
    const node = walk?.nodes.find(item => item.id === id);
    if (!walk || place === undefined || node?.kind !== 'repository') return undefined;
    const path = place ? join(row.path, place) : row.path;
    return { folder: row.id, identity: row.identity, root: row.path, place, name: node.name, shown: shown(path), flow: await flowHome(), user: await personal() };
  }
  type Located = NonNullable<Awaited<ReturnType<typeof locate>>>;
  // S8-12: repositories opened a moment ago, in memory only. Their settings are looked at each time: a filter named since
  // would not be among those overruled.
  const opened = new Map<string, { until: number; stamp: string; repository: OpenRepository }>();
  const openedKey = (folder: string, place: string) => folder + '\0' + place;
  const forget = (folder: string) => { for (const key of opened.keys()) if (key.startsWith(openedKey(folder, ''))) opened.delete(key); };
  const stampOf = async ({ common, dir }: OpenRepository) => JSON.stringify(await Promise.all([join(common, 'config'), join(dir, 'config.worktree'), dir]
    .map(async (path, at) => { const info = await lstat(path).catch(() => undefined); return info && (at < 2 ? [info.ino, info.ctimeMs] : info.ino); })));
  async function openRepository({ folder, root, place, flow, user }: Located, fresh = false): Promise<FoundRepository> {
    const key = openedKey(folder, place), kept = opened.get(key);
    if (!fresh && kept && kept.until > Date.now() && kept.stamp === await stampOf(kept.repository)) return kept.repository;
    opened.delete(key);
    const quiet = join(flow, 'workspace', 'git-home');
    await mkdir(quiet, { recursive: true, mode: 0o700 });
    const found = await personRepository(root, place, quiet, flow);
    if (!found.ok) return found;
    const repository = { ...found, closed: [flow, join(user, '.codex')] };
    if (opened.size >= openedMost) opened.delete(opened.keys().next().value!);
    opened.set(key, { until: Date.now() + openedFor, stamp: await stampOf(repository), repository });
    return repository;
  }
  /** One view of a repository. The person reads why there is none: a thrown reason would not reach the window. */
  async function look<T>(input: NodeRef, view: string, read: (repository: OpenRepository) => Promise<T>, lane: Inspection = inspection): Promise<ViewAnswer<T>> {
    session(input);
    const ask = asks(view, input);
    try {
      const at = await locate(input).catch(() => undefined);
      if (!at) return { ok: false, reason: 'missing' };
      return { ok: true, value: await lane(async () => {
        const found = await openRepository(at);
        if (!found.ok) throw new ViewRefused(found.reason);
        return read(found);
      }, ask) };
    } catch (error) { return { ok: false, reason: viewReason(error) }; }
  }
  async function repository(input: NodeRef): Promise<LocalRepository> {
    const ask = asks('local', input);
    const at = await locate(input);
    if (!at) {
      const { row, walk } = await current(input.folder);
      return localRepositorySchema.parse({ state: 'unavailable', name: walk?.nodes.find(item => item.id === input.node)?.name ?? (basename(row.path) || '/'), reason: 'missing' });
    }
    // The person opens the repository or asks for news of it: its checks run again.
    return localRepositorySchema.parse(await inspection(async () => localRepository(await openRepository(at, true), at.shown), ask));
  }

  return {
    handlers: {
      'repos.folders': async (input: Session) => { session(input); return list(); },
      'repos.addFolder': add,
      'repos.scanFolder': async (input: Session & { folder: string }) => {
        session(input);
        forget(input.folder);
        await view(input.folder, true);
        return list();
      },
      'repos.removeFolder': async (input: Session & { folder: string }): Promise<LocalFolderAdded> => {
        session(input);
        // Flow's branches of its repositories hold the person's work: they go first, one by one.
        if (db.branches.inFolder(input.folder)) return localFolderAdded.parse({ ...await list(), refused: 'branches' });
        db.folders.remove(input.folder);
        walks.delete(input.folder);
        forget(input.folder);
        return list();
      },
      'repos.local': repository,
    },
    locate, find, inspection, long, look, asks, session, confirm,
    /** The repository at a place of a folder, from Flow's own record of it: when the folder is still the one picked. */
    async at(folder: string, place: string) {
      const { row, walk } = await current(folder).catch(() => ({ row: undefined, walk: undefined }));
      if (!row || !walk || ![...walk.places.values()].includes(place)) return undefined;
      return { folder: row.id, root: row.path, place, user: await personal() };
    },
  };
}
export type LocalFolderHandlers = ReturnType<typeof localFolderHandlers>;
