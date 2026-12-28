import { z } from 'zod';
import { changedFile } from './conversations.ts';
import { memorySession } from './memory.ts';

// S7-10: folders of the person's own repositories, outside Flow's folder. The core picks a folder through the system
// window and walks it; the interface sees names and opaque ids, never a path it could send back. These repositories
// are only shown: nothing of them goes to Codex (a repository Codex may open is still a clone in workspace/repos).

export const maxLocalFolders = 20;
/** The most folders and repositories one tree shows; a larger folder is shown in part. */
export const maxLocalNodes = 2000;
export const localFolderId = z.uuid();
/** A folder or repository of the tree: a digest of its place inside the folder, the same after a new walk. */
export const localNodeId = z.string().regex(/^[0-9a-f]{32}$/);
const name = z.string().min(1).max(255);
/** Where the folder is, as the person reads it: the home folder is `~`. Shown only, never accepted back. */
const place = z.string().min(1).max(4096);
export const localNode = z.strictObject({
  id: localNodeId, parent: localNodeId.nullable(), name, kind: z.enum(['folder', 'repository']),
});
export const localFolder = z.strictObject({
  id: localFolderId, name, place,
  /** missing: the folder is gone or no longer the one the person picked (a link put in its place). */
  state: z.enum(['ready', 'missing']),
  nodes: z.array(localNode).max(maxLocalNodes),
  repositories: z.int().nonnegative(),
  /** The walk stopped at its limits: deeper or further folders are not shown. */
  truncated: z.boolean(),
  /** What the walk did not enter: links, `node_modules` and folders on another disk. */
  skipped: z.strictObject({ links: z.int().nonnegative(), modules: z.int().nonnegative(), devices: z.int().nonnegative() }),
});
export const localFolders = z.strictObject({ folders: z.array(localFolder).max(maxLocalFolders) });
/** Why a folder was not added: a system folder or the disk, Flow's own folder, one already there, too many folders. */
/** branches: Flow has branches of the folder's repositories (S7-11), removed first. */
/** different: the folder picked to confirm a missing one is at another place. */
export const folderRefusal = z.enum(['system', 'flow', 'duplicate', 'limit', 'unreadable', 'branches', 'different']);
export const localFolderAdded = localFolders.extend({
  added: localFolderId.optional(), refused: folderRefusal.optional(),
});
/**
 * The person picked a missing folder again. confirmed: another folder at the same path is now theirs, and the perimeter
 * flag of every repository in it is on again. Without it and without a refusal nothing changed: the window was
 * cancelled, or the very folder they had picked first was back.
 */
export const localFolderConfirmed = localFolders.extend({
  confirmed: z.literal(true).optional(), refused: folderRefusal.optional(),
});
export const localFolderRef = memorySession.extend({ folder: localFolderId });
export const localNodeRef = localFolderRef.extend({ node: localNodeId });

/** SHA-1, or SHA-256 for a repository made with `--object-format=sha256`. */
export const localCommitId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const localCommit = z.strictObject({
  id: localCommitId, subject: z.string().max(300), author: z.string().max(200), date: z.iso.datetime({ offset: true }),
});
/** How many commits one branch has that the other does not. */
export const branchDistance = z.strictObject({ ahead: z.int().nonnegative(), behind: z.int().nonnegative() });
export const localRepository = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('ready'), name, place,
    /** null: HEAD is not on a branch. */
    branch: z.string().min(1).max(255).nullable(),
    /** S8-12: the branch of a remote the current one follows, as of the last `git fetch`; track is null when it was not counted. */
    upstream: z.strictObject({ name: z.string().min(1).max(255), gone: z.boolean(), track: branchDistance.nullable() }).nullable(),
    /** null: no commit yet. */
    head: localCommit.nullable(),
    changes: z.strictObject({ files: z.array(changedFile).max(500), truncated: z.boolean() }),
    /** The address of `origin` (or of the first remote) without a user name or password. */
    remote: z.string().min(1).max(512).nullable(),
  }),
  /** missing: gone from the folder; git: git could not read it; foreign: its Git data is outside the picked folder. */
  z.strictObject({ state: z.literal('unavailable'), name, reason: z.enum(['missing', 'git', 'foreign']) }),
]);
export type LocalNode = z.infer<typeof localNode>;
export type LocalFolder = z.infer<typeof localFolder>;
export type LocalFolders = z.infer<typeof localFolders>;
export type LocalFolderAdded = z.infer<typeof localFolderAdded>;
export type LocalFolderConfirmed = z.infer<typeof localFolderConfirmed>;
export type FolderRefusal = z.infer<typeof folderRefusal>;
export type LocalRepository = z.infer<typeof localRepository>;
