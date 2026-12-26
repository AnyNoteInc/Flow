import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, sep } from 'node:path';
import type { BrowserWindow, Dialog } from 'electron';
import type { Storage } from '@flow/db';
import { folderIdentity, localRepository, walkFolder, type FolderWalk } from '@flow/engine';
import {
  localFolderAdded, localFolderConfirmed, localFolders, localRepository as localRepositorySchema,
  type FolderRefusal, type LocalFolder, type LocalFolderAdded, type LocalFolderConfirmed, type LocalFolders, type LocalRepository,
} from '@flow/shared';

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
const inspections = 2, waiting = 16;

export function localFolderHandlers(options: Options) {
  const { db } = options;
  const user = options.user ?? homedir();
  const walks = new Map<string, { identity: string; walk: Promise<FolderWalk>; running: boolean }>();
  let flow: string | undefined, person: string | undefined;
  const flowHome = async () => flow ??= await realpath(options.home);
  const personal = async () => person ??= await realpath(user).catch(() => user);
  // Few git inspections at a time; a renderer that asks without end is refused.
  let active = 0;
  const queue: (() => void)[] = [];
  async function inspection<T>(work: () => Promise<T>) {
    if (active >= inspections) {
      if (queue.length >= waiting) throw new Error('Repositories busy');
      await new Promise<void>(done => queue.push(done));
    }
    active++;
    try { return await work(); } finally { active--; queue.shift()?.(); }
  }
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
    return localFolderConfirmed.parse({ ...await list(), ...changed && { confirmed: true } });
  }
  /** S7-11: the repository a node of a tree names, while its folder is still the one the person picked. */
  async function locate(input: Session & { folder: string; node: string }) {
    session(input);
    const { row, walk } = await current(input.folder);
    const place = walk?.places.get(input.node);
    const node = walk?.nodes.find(item => item.id === input.node);
    if (!walk || place === undefined || node?.kind !== 'repository') return undefined;
    const path = place ? join(row.path, place) : row.path;
    return { folder: row.id, identity: row.identity, root: row.path, place, name: node.name, shown: shown(path), flow: await flowHome(), user: await personal() };
  }
  async function repository(input: Session & { folder: string; node: string }): Promise<LocalRepository> {
    session(input);
    const { row, walk } = await current(input.folder);
    const place = walk?.places.get(input.node);
    const node = walk?.nodes.find(item => item.id === input.node);
    if (!walk || place === undefined || node?.kind !== 'repository')
      return localRepositorySchema.parse({ state: 'unavailable', name: node?.name ?? (basename(row.path) || '/'), reason: 'missing' });
    const flow = await flowHome();
    const quiet = join(flow, 'workspace', 'git-home');
    await mkdir(quiet, { recursive: true, mode: 0o700 });
    const path = place ? join(row.path, place) : row.path;
    return localRepositorySchema.parse(await inspection(() => localRepository(row.path, place, quiet, shown(path), flow)));
  }

  return {
    handlers: {
      'repos.folders': async (input: Session) => { session(input); return list(); },
      'repos.addFolder': add,
      'repos.scanFolder': async (input: Session & { folder: string }) => {
        session(input);
        await view(input.folder, true);
        return list();
      },
      'repos.removeFolder': async (input: Session & { folder: string }): Promise<LocalFolderAdded> => {
        session(input);
        // Flow's branches of its repositories hold the person's work: they go first, one by one.
        if (db.branches.inFolder(input.folder)) return localFolderAdded.parse({ ...await list(), refused: 'branches' });
        db.folders.remove(input.folder);
        walks.delete(input.folder);
        return list();
      },
      'repos.local': repository,
    },
    locate, inspection, session, confirm,
    /** The repository at a place of a folder, from Flow's own record of it: when the folder is still the one picked. */
    async at(folder: string, place: string) {
      const { row, walk } = await current(folder).catch(() => ({ row: undefined, walk: undefined }));
      if (!row || !walk || ![...walk.places.values()].includes(place)) return undefined;
      return { folder: row.id, root: row.path, place, user: await personal() };
    },
  };
}
