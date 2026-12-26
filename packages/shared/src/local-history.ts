import { z } from 'zod';
import { changedFile } from './conversations.ts';
import { branchPath, maxEditedFile } from './local-branches.ts';
import { branchDistance, localCommit, localCommitId } from './local-folders.ts';

// S8-12: looking into a repository of the person's folder: its history, its branches, its code on disk and in any commit,
// and numbers about it. Git only reads it, in its sandbox (S7-10), and nothing of this goes to Codex. Names, subjects and
// authors are strangers' text: they come without control characters and are shown as text.

const count = z.int().nonnegative();
const refName = z.string().min(1).max(255);
const person = z.string().max(200);

/**
 * Why a view has no answer. missing: the repository is not in its folder; foreign: its Git data is outside the folder;
 * gone: the commit, file or folder asked for is not there; time, large: git did not finish within the limit; replaced: a
 * newer request of the same view came before this one started, and its answer is the one to show.
 */
export const viewRefusal = z.enum(['missing', 'foreign', 'gone', 'git', 'time', 'large', 'replaced']);
export const viewAnswer = <T extends z.ZodType>(value: T) => z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value }), z.strictObject({ ok: z.literal(false), reason: viewRefusal }),
]);
/** A file as git names it, for a diff: longer names and stranger characters than the editor opens. */
export const gitPath = z.string().min(1).max(4096).refine(value => !value.includes('\0') &&
  value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));

/** The history page by page, and how far back it goes. */
export const commitsOnPage = 200;
export const maxCommits = 10_000;
export const commitLabel = z.strictObject({
  /** head: the folder is on this commit and on no branch. */
  kind: z.enum(['head', 'local', 'remote', 'tag']), name: refName,
  /** The folder is on this branch now. */
  current: z.literal(true).optional(),
});
export const graphCommit = localCommit.extend({ parents: z.array(localCommitId).max(32), labels: z.array(commitLabel).max(20) });
export const commitPage = z.strictObject({
  /** Children come before their parents. In a history too long to sort in time a parent may come first. */
  commits: z.array(graphCommit).max(commitsOnPage), more: z.boolean(),
  /** Changes when a branch, a tag or HEAD moves: pages with different values are not one history, and it is read anew. */
  refs: z.string().regex(/^[0-9a-f]{64}$/),
});

export const knownBranch = z.strictObject({
  /** remote: a branch of a remote that no local branch follows. */
  kind: z.enum(['local', 'remote']),
  /** As the person's Git names it: `fix/refund`, or `origin/fix/refund` for one of a remote. */
  name: refName,
  /** The remote and the name there: what `repos.createBranch` takes. */
  remote: z.strictObject({ name: refName, branch: refName }).nullable(),
  commit: localCommitId, subject: z.string().max(300), author: person, date: z.iso.datetime(),
  /** The folder is on this branch now. */
  current: z.boolean(),
  /** The branch of a remote it follows; gone: the remote no longer has it. */
  upstream: refName.nullable(), gone: z.boolean(),
  /** Against the branch it follows and against the default branch; null: not counted. */
  track: branchDistance.nullable(), base: branchDistance.nullable(),
  /** Whether Flow can keep a copy of it (`localBranchName`). */
  usable: z.boolean(),
});
export const knownBranches = z.strictObject({
  /** The default branch the others are compared with; null: there is no commit. */
  base: refName.nullable(),
  /** The current branch first, then by the last commit. */
  branches: z.array(knownBranch).max(500),
  /** How many there are by this query: more than shown when the list was cut. */
  total: count,
  /** Counting was asked for and git finished it in time. */
  counted: z.boolean(),
  /** When the person's Git last heard from a remote; null: it has no branches of one. */
  fetched: z.iso.datetime().nullable(),
});

export const commitChanges = z.strictObject({
  /** The whole message; the first line is the subject. */
  message: z.string().max(20_000),
  /** Against the first parent; for the first commit, everything in it. */
  files: z.array(changedFile).max(500), total: count,
});

export const repositoryListing = z.strictObject({
  entries: z.array(z.strictObject({ name: z.string().min(1).max(255), kind: z.enum(['folder', 'file', 'link']) })).max(2000), truncated: z.boolean(),
});
export const repositoryFile = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().max(maxEditedFile), bytes: count }),
  z.strictObject({ kind: z.literal('binary'), bytes: count }),
  z.strictObject({ kind: z.literal('large'), bytes: count }),
  /** A link and where it leads. Nobody follows it. */
  z.strictObject({ kind: z.literal('link'), target: z.string().max(4096) }),
]);
/** Files whose path holds every word of the query; those with it in the name first. */
export const foundFiles = z.strictObject({
  files: z.array(branchPath).max(100), total: count,
  /** The repository has more files than were looked through. */
  truncated: z.boolean(),
});

const known = count.nullable();
/** About the current commit of the folder. null: git could not count it in time. */
export const repositoryStats = z.strictObject({
  commits: known, files: known, bytes: known, lines: known,
  /** What Git itself keeps on disk, in bytes. */
  stored: known,
  /** How many people made the commits, by name, and the first ones by commits. */
  people: known, authors: z.array(z.strictObject({ name: person, commits: z.int().positive() })).max(10),
  languages: z.array(z.strictObject({ name: z.string().min(1).max(40), bytes: count })).max(12),
  /** Only a part of the history was fetched: the numbers cover that part. */
  shallow: z.boolean(),
});
/** Commits of every branch in the last year, by the day of this computer. */
export const repositoryActivity = z.strictObject({
  from: z.iso.date(), to: z.iso.date(),
  days: z.array(z.strictObject({ date: z.iso.date(), commits: z.int().positive() })).max(372),
  authors: z.array(z.strictObject({ name: person, commits: z.int().positive() })).max(10),
  total: count,
  /** There were more commits than were read: the oldest days are not complete. */
  truncated: z.boolean(),
});

/** Commands the files of the repository speak for, the likelier first. The person's own only once they save them. */
const hint = z.array(z.string().min(1).max(200)).max(5);
export const commandHints = z.strictObject({ setup: hint, build: hint, test: hint });

export type ViewRefusal = z.infer<typeof viewRefusal>;
export type ViewAnswer<T> = { ok: true; value: T } | { ok: false; reason: ViewRefusal };
export type CommitLabel = z.infer<typeof commitLabel>;
export type GraphCommit = z.infer<typeof graphCommit>;
export type CommitPage = z.infer<typeof commitPage>;
export type KnownBranch = z.infer<typeof knownBranch>;
export type KnownBranches = z.infer<typeof knownBranches>;
export type CommitChanges = z.infer<typeof commitChanges>;
export type RepositoryListing = z.infer<typeof repositoryListing>;
export type RepositoryFile = z.infer<typeof repositoryFile>;
export type FoundFiles = z.infer<typeof foundFiles>;
export type RepositoryStats = z.infer<typeof repositoryStats>;
export type RepositoryActivity = z.infer<typeof repositoryActivity>;
export type CommandHints = z.infer<typeof commandHints>;
