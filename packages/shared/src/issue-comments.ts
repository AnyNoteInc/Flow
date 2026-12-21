import { z } from 'zod';
import { memorySession } from './memory.ts';
import { referenceName } from './workflows.ts';

// S6-17.4b: a comment in the company Jira. It goes out only after the person approved exactly this
// text for exactly this issue; a changed text is a new version and needs a new decision.
export const jiraIssueKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/);
export const commentBody = z.string().trim().min(1).max(4000);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const commentFailure = z.enum(['address', 'certificate', 'credentials', 'permissions', 'unreachable', 'incompatible', 'conflict', 'unconfirmed', 'interrupted']);
export const issueComment = z.strictObject({
  id: z.uuid(), runId: z.uuid(), origin: z.enum(['process', 'user']), issue: jiraIssueKey, comment: commentBody,
  status: z.enum(['pending', 'applying', 'approved', 'rejected', 'failed']), reason: commentFailure.optional(),
  version: z.int().positive(), createdAt: z.iso.datetime({ offset: true }), digest,
});
const revision = memorySession.extend(issueComment.pick({ id: true, version: true, digest: true }).shape);
export const issueCommentDecision = z.discriminatedUnion('decision', [
  revision.extend({ decision: z.literal('approve') }),
  revision.extend({ decision: z.literal('reject') }),
  revision.extend({ decision: z.literal('edit'), issue: jiraIssueKey, comment: commentBody }),
]);
/** The person asks to tell a Jira issue about the merge request of a run; the core takes the text from its receipt. */
export const issueCommentRequest = memorySession.extend({ runId: z.uuid(), issue: jiraIssueKey });
/** The write of the connectors process. */
export const companyComment = z.strictObject({
  issue: jiraIssueKey, body: commentBody, key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/), digest,
  /** Look for a comment whose answer was lost, without posting (S6-15). */
  confirm: z.literal(true).optional(),
});
/** The channel of a draft step that answers in the Jira issue the run started from. */
export const jiraChannel = referenceName.parse('jira');
export type IssueComment = z.infer<typeof issueComment>;
export type IssueCommentDecision = z.infer<typeof issueCommentDecision>;
export type CommentFailure = z.infer<typeof commentFailure>;
export type CompanyComment = z.infer<typeof companyComment>;
