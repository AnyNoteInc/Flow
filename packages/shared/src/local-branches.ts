import { z } from 'zod';
import { changedFile } from './conversations.ts';
import { localCommitId, localNodeRef } from './local-folders.ts';
import { memorySession } from './memory.ts';
import { repositoryBranch } from './repositories.ts';

// S7-11: branches of the person's own repositories. Flow keeps its own clone of the repository in its folder and a
// working copy of each branch there: the person's folder is only read. A commit stays in the clone; a push to the
// repository's remote goes through «Входящие» and runs with the person's own git sign-in.

export const maxLocalBranches = 50;
export const localBranchId = z.uuid();
export const localBranchRef = localNodeRef.extend({ branch: localBranchId });
/** A file of a working copy, as git names it: no leading slash, no `.` or `..`, nothing inside `.git`. */
export const branchPath = z.string().min(1).max(1024).refine(value =>
  ![...value].some(char => char.charCodeAt(0) < 32 || char === '\\') &&
  value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
/** A folder of a working copy; the empty name is the copy itself. */
export const branchFolder = z.union([z.literal(''), branchPath]);
const safeText = (max: number) => z.string().max(max).refine(value => ![...value].some(char => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
}));
export const localAuthor = z.strictObject({
  name: safeText(200).refine(value => value.trim().length > 0 && !/[<>]/.test(value)),
  email: z.string().max(254).regex(/^[^\s<>@]+@[^\s<>@]+$/),
});
export const localBranch = z.strictObject({
  id: localBranchId, name: repositoryBranch,
  /** The person's branch it started from. */
  base: repositoryBranch,
  head: localCommitId.nullable(),
  /** Commits on the branch since its base. */
  ahead: z.int().nonnegative(),
  /** Files changed in the working copy and not committed yet. */
  changes: z.int().nonnegative(),
  /** missing: the working copy is gone; Flow shows the branch so that the person can remove it. */
  state: z.enum(['ready', 'missing']),
  pushed: z.strictObject({ commit: localCommitId, at: z.iso.datetime() }).nullable(),
  /** A push waits in «Входящие». */
  pending: z.boolean(),
});
export const localBranches = z.strictObject({
  /** «Код не покидает периметр»: Codex does not see this repository's code. On until the person turns it off. */
  perimeter: z.boolean(),
  /** Branches of the person's repository a new branch can start from. */
  bases: z.array(repositoryBranch).max(500),
  branches: z.array(localBranch).max(maxLocalBranches),
  /** The remote a push goes to, without a user name or password; null: nowhere to push. */
  remote: z.string().min(1).max(512).nullable(),
  /** The person's git name and e-mail, to sign commits with; null when git has none. */
  author: localAuthor.nullable(),
});
/** other: the repository at this place shares no history with the one Flow's branches came from. */
export const branchRefusal = z.enum(['exists', 'base', 'limit', 'git', 'nothing', 'remote', 'pending', 'missing', 'other']);
export const localBranchesResult = localBranches.extend({
  created: localBranchId.optional(), committed: localCommitId.optional(), refused: branchRefusal.optional(),
});
export const branchEntry = z.strictObject({ name: z.string().min(1).max(255), kind: z.enum(['file', 'folder']) });
export const branchListing = z.strictObject({ entries: z.array(branchEntry).max(2000), truncated: z.boolean() });
/** A file's content and a digest of it: a save names the version it changed, and the core refuses a stale one. */
export const fileVersion = z.string().regex(/^[0-9a-f]{64}$/);
export const maxEditedFile = 1_048_576;
export const branchFile = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().max(maxEditedFile), version: fileVersion }),
  z.strictObject({ kind: z.literal('binary') }),
  z.strictObject({ kind: z.literal('large') }),
  z.strictObject({ kind: z.literal('missing') }),
]);
export const branchSave = z.discriminatedUnion('saved', [
  z.strictObject({ saved: z.literal(true), version: fileVersion }),
  /** The file changed on disk since it was opened: nothing was written, and this is what is there now. */
  z.strictObject({ saved: z.literal(false), current: branchFile }),
]);
/** A commit message: lines of text, without other control characters. */
export const commitMessage = z.string().max(2000).refine(value => value.trim().length > 0 &&
  ![...value].some(char => { const code = char.charCodeAt(0); return (code < 32 && char !== '\n' && char !== '\t') || code === 127; }));
export const branchCommitInput = localBranchRef.extend({ message: commitMessage, author: localAuthor });

/** S7-11: a push of a branch, waiting for the person in «Входящие». The card names exactly the commit that goes. */
export const branchPush = z.strictObject({
  id: z.uuid(), branch: localBranchId, repository: z.string().min(1).max(255), name: repositoryBranch, base: repositoryBranch,
  remote: z.string().min(1).max(512), commit: localCommitId,
  commits: z.array(z.strictObject({ id: localCommitId, subject: z.string().max(300) })).max(50),
  files: z.array(changedFile).max(500),
  // How many there are in all: the card shows the first ones and says how many more go with them.
  total: z.strictObject({ commits: z.int().positive(), files: z.int().nonnegative() }), createdAt: z.iso.datetime(),
}).refine(push => push.total.commits >= push.commits.length && push.total.files >= push.files.length);
export const branchPushCard = z.strictObject({
  id: z.uuid(), version: z.int().positive(), digest: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['pending', 'approved', 'rejected', 'pushed', 'failed']), push: branchPush,
});
export const branchPushDecision = memorySession.extend({
  id: z.uuid(), version: z.int().positive(), digest: z.string().regex(/^[0-9a-f]{64}$/), decision: z.enum(['approve', 'reject']),
});
export const branchPushOutcome = z.strictObject({
  state: z.enum(['pushed', 'rejected', 'failed', 'stale']),
  /** Why the push failed, as the person may read it: git's own words without addresses or tokens. */
  reason: z.string().max(500).optional(),
});

export type LocalBranch = z.infer<typeof localBranch>;
export type LocalBranches = z.infer<typeof localBranches>;
export type LocalBranchesResult = z.infer<typeof localBranchesResult>;
export type LocalAuthor = z.infer<typeof localAuthor>;
export type BranchRefusal = z.infer<typeof branchRefusal>;
export type BranchEntry = z.infer<typeof branchEntry>;
export type BranchListing = z.infer<typeof branchListing>;
export type BranchFile = z.infer<typeof branchFile>;
export type BranchSave = z.infer<typeof branchSave>;
export type BranchPush = z.infer<typeof branchPush>;
export type BranchPushCard = z.infer<typeof branchPushCard>;
export type BranchPushOutcome = z.infer<typeof branchPushOutcome>;
