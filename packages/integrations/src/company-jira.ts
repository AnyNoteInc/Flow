import { createHash } from 'node:crypto';
import { z } from 'zod';
import { jiraIssueSummary, type JiraIssueSummary } from '@flow/shared';
import { ApiFailure, call, type ApiTransport } from './company-api.js';

// Jira Server and Data Center of the company (S6-09). Reading an issue is free; a comment is
// irreversible, so it goes only with the inbox approval of exactly this text. The approval's
// digest binds the issue and the body: a changed text needs a new decision. A retry after a lost
// answer finds the first comment by its hidden property instead of posting a second one.
const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/);
const named = z.looseObject({ name: z.string().optional(), displayName: z.string().optional() }).nullish();
const issueBody = z.looseObject({
  key: issueKey,
  fields: z.looseObject({ summary: z.string(), status: named, issuetype: named, priority: named, assignee: named }),
});
const property = 'flow.delivery';
const commentList = z.looseObject({ comments: z.array(z.looseObject({
  id: z.string(), properties: z.array(z.looseObject({ key: z.string(), value: z.unknown() })).optional(),
})) });
const parse = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiFailure('incompatible');
  return result.data;
};

/** What the inbox card shows and the person approves: the digest of the issue and the exact text. */
export function jiraCommentDigest(issue: string, body: string) {
  return createHash('sha256').update(issueKey.parse(issue) + '\n' + body).digest('hex');
}
export interface JiraApproval { key: string; digest: string }

export function jiraApi(transport: ApiTransport) {
  const issuePath = (key: string) => 'rest/api/2/issue/' + issueKey.parse(key);
  async function issue(key: string): Promise<JiraIssueSummary> {
    const body = parse(issueBody, (await call(transport, { path: issuePath(key), query: [['fields', 'summary,status,issuetype,priority,assignee']] })).body);
    const text = (value: z.infer<typeof named>) => (value?.name ?? value?.displayName)?.slice(0, 100);
    return jiraIssueSummary.parse({
      key: body.key, summary: body.fields.summary.trim().slice(0, 255) || body.key, status: text(body.fields.status) ?? '',
      type: text(body.fields.issuetype) ?? '', ...(text(body.fields.priority) && { priority: text(body.fields.priority) }),
      ...(body.fields.assignee && { assignee: body.fields.assignee.displayName?.slice(0, 100) ?? body.fields.assignee.name?.slice(0, 100) }),
    });
  }
  /** Posts the approved comment once. */
  async function comment(input: { issue: string; body: string; approval: JiraApproval }) {
    const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/).parse(input.approval.key);
    if (!input.body.trim() || input.body.length > 32_000) throw new Error('Invalid comment');
    if (input.approval.digest !== jiraCommentDigest(input.issue, input.body)) throw new Error('Comment differs from the approved text');
    const path = issuePath(input.issue) + '/comment';
    const existing = parse(commentList, (await call(transport, { path, query: [['expand', 'properties'], ['orderBy', '-created'], ['maxResults', '100']] })).body);
    const previous = existing.comments.find(item => item.properties?.some(entry =>
      entry.key === property && (entry.value as { key?: unknown } | null)?.key === key));
    if (previous) return { id: previous.id, created: false };
    const response = await call(transport, { method: 'POST', path, query: [],
      body: { body: input.body, properties: [{ key: property, value: { key } }] } });
    return { id: parse(z.looseObject({ id: z.string() }), response.body).id, created: true };
  }
  return { issue, comment };
}
