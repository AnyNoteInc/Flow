import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { closedFolders } from '@flow/config';
import type { Storage } from '@flow/db';
import {
  branchCopy, branchOutgoing, branchState, commitBranch, createBranch, listFolder, localClone, personAuthor, personBranches, pushBranch,
  readBranchFile, removeBranch, syncClone, writeBranchFile, type BranchHome, type WorkingCopy,
} from '@flow/engine';
import {
  branchFile, branchListing, branchPushCard, branchPushOutcome, branchSave, localBranchesResult, workspaceLocation,
  type BranchFile, type BranchListing, type BranchPushCard, type BranchPushOutcome, type BranchRefusal, type BranchSave,
  type LocalAuthor, type LocalBranch, type LocalBranchesResult, type WorkspaceLocation,
} from '@flow/shared';
import type { localFolderHandlers } from './local-folders';

// S7-11: Flow's branches of the person's own repositories. The core keeps a clone of each such repository in its folder
// and a working copy per branch; the person's folder is only read. A commit stays in the clone. A push goes to
// «Входящие» first and, once approved, runs with the person's own git sign-in.

type Folders = ReturnType<typeof localFolderHandlers>;
type Session = { generation: number };
type NodeRef = Session & { folder: string; node: string };
type BranchRef = NodeRef & { branch: string };
interface Options {
  db: Pick<Storage, 'branches' | 'getSettings' | 'folders'>;
  home: string;
  folders: Pick<Folders, 'locate' | 'inspection' | 'at' | 'confirm' | 'handlers'>;
  owner: (generation: number) => string | undefined;
  /** Training and tests: a remote may be a folder of this computer. */
  local: boolean;
  /** The pushes in «Входящие» changed. */
  changed: () => void;
  /** Whether a text holds something like a secret: such words of git are not shown. */
  sensitive: (text: string) => boolean;
  /** The perimeter of the repository was turned on: a turn of a session in its branch stops. */
  sealed?: (repository: string) => void;
  /** How long a removal waits for the person's disk, in ms. */
  patience?: number;
}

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

  async function view(input: NodeRef, extra: Partial<Pick<LocalBranchesResult, 'created' | 'committed' | 'refused'>> = {}): Promise<LocalBranchesResult> {
    const repo = await located(input);
    const home = await branchHome();
    const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, options.local));
    const row = db.branches.find(repo.folder, repo.place);
    const branches: LocalBranch[] = [];
    for (const branch of row ? db.branches.branches(row.id) : []) {
      const copy = await branchCopy(home, row!.id, branch.id);
      const state = copy ? await branchState(home, copy, branch.base).catch(() => undefined) : undefined;
      branches.push({ id: branch.id, name: branch.name, base: branch.base, head: state?.head ?? null, ahead: state?.ahead ?? 0,
        changes: state?.changes ?? 0, state: state ? 'ready' : 'missing', pending: db.branches.pending(branch.id),
        pushed: branch.pushedCommit && branch.pushedAt ? { commit: branch.pushedCommit, at: new Date(branch.pushedAt).toISOString() } : null });
    }
    const author: LocalAuthor | null = person.ok ? person.author ?? await personAuthor(repo.user, home.quiet) : null;
    return localBranchesResult.parse({
      perimeter: row?.perimeter ?? true, bases: person.ok ? person.bases : [], branches,
      remote: person.ok ? person.remote?.shown ?? null : null, author, ...extra,
    });
  }
  const refused = (input: NodeRef, reason: BranchRefusal) => view(input, { refused: reason });
  /** Another repository stands at the place, or it cannot be told: the consent was for the one before it. */
  function seal(repository: string) {
    if (db.branches.get(repository)?.perimeter !== false) return;
    db.branches.setPerimeter(repository, true, 'system');
    options.sealed?.(repository);
  }

  async function create(input: NodeRef & { name: string; base: string }) {
    const repo = await located(input);
    const row = db.branches.ensure(repo.folder, repo.place);
    return queued(row.id, async () => {
      const added = db.branches.addBranch(row.id, input.name, input.base);
      if ('refused' in added) return refused(input, added.refused);
      const home = await branchHome();
      // Branches without their clone (it is gone, or the working folder was changed): a new clone has nothing to tell the
      // repository by, so the consent does not go over to it.
      if (db.branches.branches(row.id).some(item => item.id !== added.id) && !await lstat(localClone(home, row.id)).catch(() => undefined)) seal(row.id);
      // The folder may be put aside while this waits or copies: it is looked at again on both sides of the copy.
      const made = await options.folders.inspection(async () => { await located(input); return syncClone(home, repo.root, repo.place, row.id, options.local); })
        .then(async (synced): Promise<{ ok: true } | { ok: false; reason: string }> => {
          if (!synced.ok) return synced;
          await located(input);
          return createBranch(home, row.id, added.id, input.name, input.base);
        })
        .catch(() => ({ ok: false as const, reason: 'git' }));
      if (!made.ok) {
        db.branches.removeBranch(added.id);
        // The first branch did not come: the clone made for it goes too, nothing of the person's code stays behind.
        if (!db.branches.branches(row.id).length) await rm(localClone(home, row.id), { recursive: true, force: true });
        if (made.reason === 'other') seal(row.id);
        return refused(input, made.reason === 'base' || made.reason === 'exists' || made.reason === 'other' ? made.reason : made.reason === 'missing' ? 'missing' : 'git');
      }
      return view(input, { created: added.id });
    });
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
      return view(input).catch(() => localBranchesResult.parse({ perimeter: db.branches.get(row.id)?.perimeter ?? true, bases: [], branches: [], remote: null, author: null }));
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
      const person = place && await options.folders.inspection(() => personBranches(home, place.root, place.place, options.local, row.id));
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
    await removeBranch(home, repository, branch.id, branch.name, last);
    db.branches.removeBranch(branch.id);
  }
  /** Every branch of a folder's repositories, with their copies and clones: the folder is about to leave the list. */
  async function removeAll(folder: string) {
    const home = await branchHome();
    for (const row of db.branches.repositories(folder))
      await queued(row.id, async () => { for (const branch of db.branches.branches(row.id)) await drop(home, row.id, branch); });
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
      const state = await branchState(home, copy, branch.base);
      if (!state.head || state.ahead === 0 || state.head === branch.pushedCommit) return refused(input, 'nothing');
      const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, options.local, row.id));
      // Another repository at the same place: its remote is not where this branch goes.
      if (person.ok && !person.same) {
        seal(row.id);
        return refused(input, 'other');
      }
      if (!person.ok || !person.remote) return refused(input, 'remote');
      const outgoing = await branchOutgoing(home, copy, branch.base, state.head);
      db.branches.createPush(who, {
        id: randomUUID(), branch: branch.id, repository: repo.name, name: branch.name, base: branch.base, remote: person.remote.shown,
        commit: state.head, commits: outgoing.commits, files: outgoing.files, total: outgoing.total, createdAt: new Date().toISOString(),
      });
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
      const state = copy && await branchState(home, copy, branch.base).catch(() => undefined);
      if (!state || state.head !== card.push.commit) return stale(who, card);
      // The remote is read again from the person's repository: the card named it, and it may have changed since.
      const place = await options.folders.at(row.folder, row.place);
      const person = place && await options.folders.inspection(() => personBranches(home, place.root, place.place, options.local, row.id));
      if (person && person.ok && !person.same) seal(row.id);
      const remote = person && person.ok && person.same ? person.remote : undefined;
      if (!place || !remote || remote.shown !== card.push.remote) return stale(who, card);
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
    /** The working copy of a branch, for the chat session in it: by id, with the repository's perimeter. */
    async session(branchId: string) {
      const branch = db.branches.branch(branchId);
      const row = branch && db.branches.get(branch.repository);
      if (!branch || !row) return undefined;
      const home = await branchHome();
      const copy = await branchCopy(home, row.id, branch.id);
      return copy && { copy, branch, repository: row, clone: join(home.workspace, 'repos', 'local-' + row.id), home };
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
      'repos.branches': (input: NodeRef) => view(input),
      'repos.perimeter': async (input: NodeRef & { perimeter: boolean }) => {
        const repo = await located(input);
        const row = db.branches.ensure(repo.folder, repo.place);
        // The flag opens the code of Flow's branches. They may be of the repository that stood here before: the person
        // sees another one now, and their consent is not about the old code.
        if (!input.perimeter && db.branches.branches(row.id).length) {
          const home = await branchHome();
          const person = await options.folders.inspection(() => personBranches(home, repo.root, repo.place, options.local, row.id));
          if (!person.ok) return refused(input, 'git');
          if (!person.same) {
            seal(row.id);
            return refused(input, 'other');
          }
        }
        // The folder was confirmed anew meanwhile: that turned the flag on, and this consent was given before it.
        if (!input.perimeter && db.folders.get(repo.folder)?.identity !== repo.identity) throw new Error('Folder changed');
        db.branches.setPerimeter(row.id, input.perimeter);
        if (input.perimeter) options.sealed?.(row.id);
        return view(input);
      },
      'repos.createBranch': create,
      'repos.removeBranch': remove,
      'repos.tree': async (input: BranchRef & { dir: string }): Promise<BranchListing> => branchListing.parse(await listFolder(await copyOf(input), input.dir)),
      'repos.read': async (input: BranchRef & { path: string }): Promise<BranchFile> => branchFile.parse(await readBranchFile(await copyOf(input), input.path)),
      'repos.write': async (input: BranchRef & { path: string; text: string; version: string | null }): Promise<BranchSave> =>
        branchSave.parse(await writeBranchFile(await copyOf(input), input.path, input.text, input.version)),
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
