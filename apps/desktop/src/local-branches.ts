import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { closedFolders } from '@flow/config';
import type { LocalBranchRow, Storage } from '@flow/db';
import {
  branchCopy, branchOutgoing, branchState, commitBranch, createBranch, fetchCommand, findInCopy, listFolder, localClone, personAuthor, personBranches, pushBranch,
  readBranchFile, removeBranch, syncClone, updateBranch, viewReason, workingChanges, workingDiff, writeBranchFile, type BranchBase, type BranchHome, type WorkingCopy,
} from '@flow/engine';
import {
  branchFile, branchListing, branchPushCard, branchPushOutcome, branchSave, credentialLiteral, localBranchesResult, localBranchName, sensitiveKey, workspaceLocation,
  type BranchFile, type BranchListing, type BranchPushCard, type BranchPushOutcome, type BranchRefusal, type BranchSave,
  type LocalAuthor, type LocalBranch, type LocalBranchesResult, type RepositoryCommands, type ViewAnswer, type WorkspaceLocation,
} from '@flow/shared';
import type { Look } from './inspections';
import type { localFolderHandlers, NodeRef } from './local-folders';

// S7-11: Flow's branches of the person's own repositories. The core keeps a clone of each such repository in its folder
// and a working copy per branch; the person's folder is only read. A commit stays in the clone. A push goes to
// «Входящие» first and, once approved, runs with the person's own git sign-in.

type Folders = ReturnType<typeof localFolderHandlers>;
type Session = { generation: number };
type BranchRef = NodeRef & { branch: string };
interface Options {
  db: Pick<Storage, 'branches' | 'getSettings' | 'folders'>;
  home: string;
  folders: Pick<Folders, 'locate' | 'inspection' | 'long' | 'asks' | 'at' | 'confirm' | 'handlers'>;
  owner: (generation: number) => string | undefined;
  /** Training and tests: a remote may be a folder of this computer. */
  local: boolean;
  /** The pushes in «Входящие» changed. */
  changed: () => void;
  /** Whether a text holds something like a secret: such words of git are not shown. */
  sensitive: (text: string) => boolean;
  /** The perimeter of the repository was turned on: a turn of a session in its branch stops. */
  sealed?: (repository: string) => void;
  /** The working copy of the branch is about to go: its terminals end first. */
  leaving?: (branch: string) => Promise<void>;
  /** How long a removal waits for the person's disk, in ms. */
  patience?: number;
}
const baseOf = ({ id, base, remote }: LocalBranchRow): BranchBase => ({ branch: id, base, remote });
const none: RepositoryCommands = { setup: null, build: null, test: null };
/** `TOKEN=abc make`: a value the vault does not know, under a name that says what it is. A variable (`$TOKEN`), a file or a switch is fine. */
const namesSecret = (text: string) => credentialLiteral(text) || [...text.matchAll(/([\w.-]{1,160})=["']?([^\s"';&|]+)/g)].some(([, key, value]) =>
  sensitiveKey.test(key!) && !/(?:file|path|dir|jar)$/i.test(key!) && !/^(?:\$.*|true|false|on|off|yes|no|\d{1,3})$/i.test(value!));

export function localBranchHandlers(options: Options) {
  const { db } = options;
  // One change of a repository's clone at a time: a sync, a new branch, a commit or a push.
  const serial = new Map<string, Promise<unknown>>();
  function queued<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (serial.get(key) ?? Promise.resolve()).then(work, work);
    serial.set(key, next.catch(() => undefined));
    return next;
  }
  async function branchHome(): Promise<BranchHome> {
    const flow = await realpath(options.home);
    const workspace = join(flow, workspaceLocation.parse((db.getSettings('data') as { workspace?: WorkspaceLocation }).workspace ?? 'workspace'));
    const quiet = join(workspace, 'git-home');
    await mkdir(quiet, { recursive: true, mode: 0o700 });
    return { flow, workspace, quiet };
  }
  function owner({ generation }: Session) {
    const found = options.owner(generation);
    if (!found) throw new Error('Repositories unavailable');
    return found;
  }
  async function located(input: NodeRef) {
    owner(input);
    const found = await options.folders.locate(input);
    if (!found) throw new Error('Unknown repository');
    return found;
  }
  /** The branch of this very repository, and its working copy when it is still there. */
  async function branchOf(input: BranchRef) {
    const repo = await located(input);
    const row = db.branches.find(repo.folder, repo.place);
    const branch = db.branches.branch(input.branch);
    if (!row || !branch || branch.repository !== row.id) throw new Error('Unknown branch');
    const home = await branchHome();
    return { repo, row, branch, home, copy: await branchCopy(home, row.id, branch.id) };
  }
  async function copyOf(input: BranchRef): Promise<WorkingCopy> {
    const { copy } = await branchOf(input);
    if (!copy) throw new Error('Branch missing');
    return copy;
  }

  /** S8-12: one look into the working copy of a branch; the person reads why there is none. */
  async function look<T>(input: BranchRef, name: string, read: (copy: WorkingCopy) => Promise<T>): Promise<ViewAnswer<T>> {
    owner(input);
    const ask = options.folders.asks(name, input);
    const found = await branchOf(input).catch(() => undefined);
    if (!found?.copy) return { ok: false, reason: 'missing' };
    const { copy } = found;
    try { return { ok: true, value: await options.folders.inspection(() => read(copy), ask) }; } catch (error) { return { ok: false, reason: viewReason(error) }; }
  }

  async function view(input: NodeRef, extra: Partial<Pick<LocalBranchesResult, 'created' | 'committed' | 'updated' | 'refused'>> = {}, look?: Look): Promise<LocalBranchesResult> {
    const repo = await located(input);
    const home = await branchHome();
    const row = db.branches.find(repo.folder, repo.place);
    const rows = row ? db.branches.branches(row.id) : [];
    const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, rows.map(baseOf), options.local), look);
    const shown = async (branch: LocalBranchRow): Promise<LocalBranch> => {
      const copy = await branchCopy(home, row!.id, branch.id);
      const state = copy ? await branchState(home, copy, baseOf(branch), person.ok ? person.tips.get(branch.id) : undefined).catch(() => undefined) : undefined;
      return { id: branch.id, name: branch.name, base: branch.base, baseRemote: branch.remote, head: state?.head ?? null, ahead: state?.ahead ?? 0, outdated: state?.outdated ?? false,
        changes: state ? state.changes : 0, state: state ? 'ready' : 'missing', pending: db.branches.pending(branch.id),
        fetch: state ? fetchCommand(home, row!.id, branch.name, join(repo.root, repo.place), person.ok && person.current === branch.name) : null,
        pushed: branch.pushedCommit && branch.pushedAt ? { commit: branch.pushedCommit, at: new Date(branch.pushedAt).toISOString() } : null };
    };
    const branches: LocalBranch[] = [];
    for (let at = 0; at < rows.length; at += 4) branches.push(...await Promise.all(rows.slice(at, at + 4).map(shown)));
    const author: LocalAuthor | null = person.ok ? person.author ?? await personAuthor(repo.user, home.quiet) : null;
    return localBranchesResult.parse({
      perimeter: row?.perimeter ?? true, bases: person.ok ? person.bases : [], branches, commands: row?.commands ?? none,
      remote: person.ok ? person.remote?.shown ?? null : null, author, ...extra,
    });
  }
  const refused = (input: NodeRef, reason: BranchRefusal) => view(input, { refused: reason });
  /** How often the code of a repository was closed: a consent given before that does not open it again. */
  const closings = new Map<string, number>();
  /** Another repository stands at the place, or it cannot be told: the consent was for the one before it. */
  function seal(repository: string) {
    closings.set(repository, (closings.get(repository) ?? 0) + 1);
    if (db.branches.get(repository)?.perimeter !== false) return;
    db.branches.setPerimeter(repository, true, 'system');
    options.sealed?.(repository);
  }
  /**
   * Flow's clone, up to date with the person's repository; `reason`: why it is not. The folder may be put aside while this
   * waits or copies: it is looked at again on both sides of the copy.
   */
  async function sync(input: NodeRef, home: BranchHome, repo: { root: string; place: string }, repository: string): Promise<{ ok: true } | { ok: false; reason: BranchRefusal }> {
    const synced = await options.folders.long(async () => {
      await located(input);
      return syncClone(home, repo.root, repo.place, repository, db.branches.branches(repository).map(baseOf));
    }).then(async made => { if (made.ok) await located(input); return made; }).catch(() => ({ ok: false as const, reason: 'git' as const }));
    if (!synced.ok && synced.reason === 'other') seal(repository);
    return synced.ok ? synced : { ok: false, reason: synced.reason === 'foreign' ? 'git' : synced.reason };
  }

  async function create(input: NodeRef & { name: string; base: string; remote?: string | null }) {
    const repo = await located(input);
    if (!localBranchName.safeParse(input.name).success) return refused(input, 'name');
    if (![input.base, input.remote ?? 'origin'].every(name => localBranchName.safeParse(name).success)) return refused(input, 'base');
    const row = db.branches.ensure(repo.folder, repo.place);
    return queued(row.id, async () => {
      const added = db.branches.addBranch(row.id, input.name, input.base, input.remote ?? null);
      if ('refused' in added) return refused(input, added.refused);
      const home = await branchHome();
      // Branches without their clone (it is gone, or the working folder was changed): a new clone has nothing to tell the
      // repository by, so the consent does not go over to it.
      if (db.branches.branches(row.id).some(item => item.id !== added.id) && !await lstat(localClone(home, row.id)).catch(() => undefined)) seal(row.id);
      const from = { branch: added.id, base: input.base, remote: input.remote ?? null };
      const synced = await sync(input, home, repo, row.id);
      const made = synced.ok ? await createBranch(home, row.id, from, input.name).catch(() => ({ ok: false as const, reason: 'git' as const })) : synced;
      if (!made.ok) {
        db.branches.removeBranch(added.id);
        // The first branch did not come: the clone made for it goes too, nothing of the person's code stays behind.
        if (!db.branches.branches(row.id).length) await rm(localClone(home, row.id), { recursive: true, force: true });
        return refused(input, made.reason);
      }
      return view(input, { created: added.id });
    });
  }
  /** S8-12: later commits of the base, as the person's repository has them now, come into the branch. */
  async function update(input: BranchRef & { author?: LocalAuthor }) {
    const { repo, row, branch, home, copy } = await branchOf(input);
    if (!copy) return refused(input, 'missing');
    return queued(row.id, async () => {
      const synced = await sync(input, home, repo, row.id);
      if (!synced.ok) return refused(input, synced.reason);
      const person = input.author ? undefined : await options.folders.inspection(() => personBranches(home, repo.root, repo.place));
      const author = input.author ?? (person?.ok ? person.author : null) ?? await personAuthor(repo.user, home.quiet);
      const made = await updateBranch(home, copy, baseOf(branch), branch.name, author)
        .catch((error: Error) => ({ ok: false as const, reason: error.message === 'git timed out' ? 'time' as const : 'git' as const }));
      return made.ok ? view(input, { updated: made.updated }) : refused(input, made.reason);
    });
  }
  /** Only the person writes these, on the screen: no tool of Codex, no import and no package reaches them. */
  async function commands({ setup, build, test, ...input }: NodeRef & RepositoryCommands) {
    const repo = await located(input);
    const given = [setup, build, test].filter(text => text !== null);
    if (given.some(text => namesSecret(text) || options.sensitive(text))) return refused(input, 'secret');
    db.branches.setCommands(db.branches.ensure(repo.folder, repo.place).id, { setup, build, test });
    return view(input);
  }
  /** Removal goes by Flow's own record: it works also when the person's repository is no longer where it was. */
  async function remove(input: BranchRef) {
    owner(input);
    const branch = db.branches.branch(input.branch);
    const row = branch && db.branches.get(branch.repository);
    if (!branch || !row || row.folder !== input.folder) throw new Error('Unknown branch');
    const home = await branchHome();
    return queued(row.id, async () => {
      // The clone goes with its last branch, and with it the means to tell the repository the consent was given for.
      const all = db.branches.branches(row.id);
      if (all.length === 1 && all[0]!.id === branch.id && !await sameThere(home, row)) seal(row.id);
      await drop(home, row.id, branch);
      options.changed();
      return view(input).catch(() => localBranchesResult.parse({ perimeter: db.branches.get(row.id)?.perimeter ?? true, bases: [], branches: [], commands: row.commands, remote: null, author: null }));
    });
  }
  /**
   * Whether the repository Flow's clone was made of is still at its place; a repository that is closed anyway is not
   * read. A disk that does not answer in time counts as another repository: the removal does not wait for it.
   */
  async function sameThere(home: BranchHome, row: { id: string; folder: string; place: string }) {
    if (db.branches.get(row.id)?.perimeter !== false) return true;
    const read = async () => {
      const place = await options.folders.at(row.folder, row.place);
      const person = place && await options.folders.inspection(() => personBranches(home, place.root, place.place, [], options.local, row.id));
      return !!person && person.ok && person.same;
    };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>(done => { timer = setTimeout(done, options.patience ?? 15_000, false); });
    return Promise.race([read().catch(() => false), late]).finally(() => clearTimeout(timer));
  }
  async function drop(home: BranchHome, repository: string, branch: { id: string; name: string }) {
    // Read again inside the queue: a repeated removal finds the branch gone and leaves the clone to the others.
    const all = db.branches.branches(repository);
    if (!all.some(item => item.id === branch.id)) return;
    const last = !all.some(item => item.id !== branch.id);
    await options.leaving?.(branch.id).catch(() => undefined);
    await removeBranch(home, repository, branch.id, branch.name, last);
    db.branches.removeBranch(branch.id);
  }
  /** Every branch of a folder's repositories, with their copies and clones: the folder is about to leave the list. */
  async function removeAll(folder: string) {
    const home = await branchHome();
    for (const row of db.branches.repositories(folder))
      // Should it stop half way, the code of the rest is closed: their clone may be gone.
      await queued(row.id, async () => { seal(row.id); for (const branch of db.branches.branches(row.id)) await drop(home, row.id, branch); });
    options.changed();
  }
  async function commit(input: BranchRef & { message: string; author: LocalAuthor }) {
    const { row, home } = await branchOf(input);
    const copy = await copyOf(input);
    return queued(row.id, async () => {
      const made = await commitBranch(home, copy, input.message, input.author).catch(() => ({ ok: false as const, reason: 'git' as const }));
      return made.ok ? view(input, { committed: made.head }) : refused(input, made.reason);
    });
  }
  async function push(input: BranchRef) {
    const who = owner(input);
    const { repo, row, branch, home, copy } = await branchOf(input);
    if (!copy) return refused(input, 'missing');
    return queued(row.id, async () => {
      if (db.branches.pending(branch.id)) return refused(input, 'pending');
      const state = await branchState(home, copy, baseOf(branch));
      if (!state.head || state.ahead === 0) return refused(input, 'nothing');
      const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, [], options.local, row.id));
      // Another repository at the same place: its remote is not where this branch goes.
      if (person.ok && !person.same) {
        seal(row.id);
        return refused(input, 'other');
      }
      if (!person.ok || !person.remote) return refused(input, 'remote');
      const outgoing = await branchOutgoing(home, copy, baseOf(branch), { name: branch.name, head: state.head, pushed: db.branches.sent(branch.id, person.remote.digest) ?? null },
        { git: person.git, remote: person.remote.name });
      if (outgoing.server === 'same') return refused(input, 'nothing');
      db.branches.createPush(who, {
        id: randomUUID(), branch: branch.id, repository: repo.name, name: branch.name, base: branch.base, remote: person.remote.shown,
        commit: state.head, commits: outgoing.commits, files: outgoing.files, total: outgoing.total, createdAt: new Date().toISOString(),
        hidden: outgoing.hidden, server: outgoing.server,
      }, person.remote.digest);
      options.changed();
      return view(input);
    });
  }

  /** The approved push: the very commit of the card, to the very remote it named, or none at all. */
  async function decide(input: Session & { id: string; version: number; digest: string; decision: 'approve' | 'reject' }): Promise<BranchPushOutcome> {
    const who = owner(input);
    const card = db.branches.push(who, input.id);
    if (!card || card.status !== 'pending' || card.version !== input.version || card.digest !== input.digest) return { state: 'stale' };
    const branch = db.branches.branch(card.push.branch);
    const row = branch && db.branches.get(branch.repository);
    if (input.decision === 'reject' || !branch || !row) {
      db.branches.decidePush(who, card.id, card.version, card.digest, 'reject');
      options.changed();
      return { state: input.decision === 'reject' ? 'rejected' : 'stale' };
    }
    return queued(row.id, async () => {
      const home = await branchHome();
      const copy = await branchCopy(home, row.id, branch.id);
      const state = copy && await branchState(home, copy, baseOf(branch)).catch(() => undefined);
      if (!state || state.head !== card.push.commit) return stale(who, card);
      // The remote is read again from the person's repository: the card named it, and it may have changed since. The
      // shown form leaves out a sign-in and may be only the host, so the exact address is compared by its digest.
      const place = await options.folders.at(row.folder, row.place);
      const person = place && await options.folders.inspection(() => personBranches(home, place.root, place.place, [], options.local, row.id));
      if (person?.ok && !person.same) seal(row.id);
      const remote = person?.ok && person.same ? person.remote : undefined;
      const target = db.branches.pushTarget(who, card.id);
      if (!place || !remote || !target || remote.digest !== target || remote.shown !== card.push.remote) return stale(who, card);
      if (!db.branches.decidePush(who, card.id, card.version, card.digest, 'approve')) return { state: 'stale' };
      options.changed();
      const pushed = await pushBranch(home, row.id, remote.url, branch.name, card.push.commit, place.user, options.local);
      db.branches.finishPush(card.id, pushed.ok ? 'pushed' : 'failed', branch.id, card.push.commit);
      options.changed();
      return branchPushOutcome.parse(pushed.ok ? { state: 'pushed' } :
        { state: 'failed', reason: options.sensitive(pushed.reason) ? 'git не смог отправить ветку.' : pushed.reason });
    });
  }
  function stale(who: string, card: BranchPushCard): BranchPushOutcome {
    db.branches.decidePush(who, card.id, card.version, card.digest, 'reject');
    options.changed();
    return { state: 'stale' };
  }
  return {
    /**
     * Whether an observation may show the code to Codex: the flag is off, the folder is the one the person added, and the
     * repository is the one Flow's branches came from. Without branches there is nothing to tell the repository by.
     */
    async open({ id, folder, place }: { id: string; folder: string; place: string }) {
      if (db.branches.get(id)?.perimeter !== false) return false;
      const at = await options.folders.at(folder, place);
      if (!at) return false;
      if (db.branches.branches(id).length) {
        const home = await branchHome();
        const person = await options.folders.inspection(() => personBranches(home, at.root, at.place, [], options.local, id));
        if (person.ok && !person.same) seal(id);
        if (!person.ok || !person.same) return false;
      }
      return db.branches.get(id)?.perimeter === false;
    },
    /** S7-11: what a chat session in the branch gets. Code only for a repository whose perimeter flag is off. */
    async chat(branchId: string) {
      const branch = db.branches.branch(branchId);
      const row = branch && db.branches.get(branch.repository);
      if (!branch || !row) return undefined;
      const home = await branchHome();
      const copy = await branchCopy(home, row.id, branch.id);
      const temp = await lstat(copy ? copy.path + '-tmp' : '').catch(() => undefined);
      if (!copy || !temp?.isDirectory() || temp.isSymbolicLink()) return undefined;
      const workspace = workspaceLocation.parse((db.getSettings('data') as { workspace?: WorkspaceLocation }).workspace ?? 'workspace');
      return { id: branch.id, title: 'Ветка ' + branch.name, name: branch.name, perimeter: row.perimeter,
        code: { branch: branch.id, repository: row.id, workspace, name: branch.name, closed: closedFolders(db.folders.list().map(folder => folder.path)).slice(0, 20) } };
    },
    /**
     * S8-12: where a terminal of the branch opens and the commands it may run. By Flow's own record, so it works also when
     * the person's folder is away; undefined: there is no such branch, or its working copy is gone.
     */
    async place({ branch: branchId, folder }: Pick<BranchRef, 'branch' | 'folder'>) {
      const branch = db.branches.branch(branchId);
      const row = branch && db.branches.get(branch.repository);
      if (!branch || !row || row.folder !== folder) return undefined;
      const copy = await branchCopy(await branchHome(), row.id, branch.id);
      return copy && { title: branch.name, copy, commands: row.commands };
    },
    handlers: {
      'repos.removeFolder': async (input: Session & { folder: string; branches?: true }) => {
        owner(input);
        if (input.branches) await removeAll(input.folder);
        return options.folders.handlers['repos.removeFolder']({ generation: input.generation, folder: input.folder });
      },
      // S7-10: the folder is the person's again, with its branches; Codex loses their code until the person allows it anew.
      'repos.confirmFolder': (input: Session & { folder: string }) =>
        options.folders.confirm(input, repositories => { for (const id of repositories) options.sealed?.(id); }),
      'repos.branches': (input: NodeRef) => view(input, {}, options.folders.asks('branches', input)),
      'repos.perimeter': async (input: NodeRef & { perimeter: boolean }) => {
        const repo = await located(input);
        const row = db.branches.ensure(repo.folder, repo.place);
        const closed = closings.get(row.id);
        if (input.perimeter) closings.set(row.id, (closed ?? 0) + 1);
        // The flag opens the code of Flow's branches. They may be of the repository that stood here before: the person
        // sees another one now, and their consent is not about the old code.
        if (!input.perimeter && db.branches.branches(row.id).length) {
          const home = await branchHome();
          const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, [], options.local, row.id));
          if (!person.ok) return refused(input, 'git');
          if (!person.same) {
            seal(row.id);
            return refused(input, 'other');
          }
        }
        // The folder was confirmed anew meanwhile: that turned the flag on, and this consent was given before it.
        if (!input.perimeter && db.folders.get(repo.folder)?.identity !== repo.identity) throw new Error('Folder changed');
        if (!input.perimeter && closings.get(row.id) !== closed) return view(input);
        db.branches.setPerimeter(row.id, input.perimeter);
        if (input.perimeter) options.sealed?.(row.id);
        return view(input);
      },
      'repos.createBranch': create,
      'repos.updateBranch': update,
      'repos.removeBranch': remove,
      'repos.commands': commands,
      'repos.tree': async (input: BranchRef & { dir: string }): Promise<BranchListing> => branchListing.parse(await listFolder(await copyOf(input), input.dir)),
      'repos.read': async (input: BranchRef & { path: string }): Promise<BranchFile> => branchFile.parse(await readBranchFile(await copyOf(input), input.path)),
      'repos.write': async (input: BranchRef & { path: string; text: string; version: string | null }): Promise<BranchSave> =>
        branchSave.parse(await writeBranchFile(await copyOf(input), input.path, input.text, input.version)),
      'repos.branchChanges': (input: BranchRef) => look(input, 'branchChanges', copy => workingChanges(copy)),
      'repos.branchDiff': (input: BranchRef & { path: string }) => look(input, 'branchDiff', copy => workingDiff(copy, input.path)),
      'repos.branchFind': (input: BranchRef & { query: string }) => look(input, 'branchFind', copy => findInCopy(copy, input.query)),
      'repos.commit': commit,
      'repos.push': push,
      'inbox.pushes': ({ generation }: Session): BranchPushCard[] => {
        const who = options.owner(generation);
        return who ? db.branches.pushes(who).map(card => branchPushCard.parse(card)) : [];
      },
      'inbox.decidePush': decide,
    },
  };
}
