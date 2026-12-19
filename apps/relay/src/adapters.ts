import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import { normalizeChange, normalizeIssue } from '@flow/integrations';
import { plainInstruction, projectName, referenceName, sentryIssue, type ChangePayload, type RelaySourceConfig,
  type RoutedEvent, type SourceKind } from '@flow/shared';

// Webhook formats follow the public documentation of Sentry integration webhooks,
// GitLab project webhooks and Jira webhooks. They are exercised only with fictional
// fixtures until a real source is connected (open questions 5 and 8).

function same(a: string, b: string) {
  // Hash both sides: equal lengths for timingSafeEqual without leaking the length.
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
function header(headers: IncomingHttpHeaders, name: string) {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/** Checks the sender before the body is parsed. */
export function verify(config: RelaySourceConfig, secret: string, headers: IncomingHttpHeaders, body: Buffer) {
  if (config.scheme === 'token') {
    const token = header(headers, 'x-gitlab-token');
    return token !== undefined && same(token, secret);
  }
  const expected = createHmac('sha256', secret).update(body).digest('hex');
  const jira = header(headers, 'x-hub-signature');
  const given = config.source === 'sentry' ? header(headers, 'sentry-hook-signature')
    : jira?.startsWith('sha256=') ? jira.slice(7) : undefined;
  return given !== undefined && /^[0-9a-f]{64}$/.test(given) && same(given, expected);
}

const sentryHook = z.object({
  action: z.enum(['created', 'resolved', 'unresolved', 'ignored']),
  data: z.object({ issue: z.unknown() }),
});

const gitlabTime = z.string().max(40).transform((value, ctx) => {
  // GitLab sends "2026-12-18 10:00:00 UTC" or "+0300" offsets in some hooks and ISO 8601 in others.
  const normalized = value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|([+-]\d{2})(\d{2}))$/,
    (_, day, time, hours, minutes) => day + 'T' + time + (hours ? hours + ':' + minutes : 'Z'));
  const time = Date.parse(normalized);
  if (Number.isNaN(time)) { ctx.addIssue({ code: 'custom', message: 'Invalid time' }); return z.NEVER; }
  return new Date(time).toISOString();
});
const id = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const gitlabBase = z.object({ user: z.object({ username: z.string() }), project: z.object({ path_with_namespace: z.string() }) });
const gitlabNote = gitlabBase.extend({
  object_attributes: z.object({ id, note: z.string(), noteable_type: z.string(), created_at: gitlabTime }),
  merge_request: z.object({ iid: id }).optional(),
});
const gitlabMerge = gitlabBase.extend({
  object_attributes: z.object({ id, iid: id, action: z.string().optional(), updated_at: gitlabTime }),
});
const gitlabPipeline = gitlabBase.extend({
  object_attributes: z.object({ id, status: z.string(), finished_at: gitlabTime.nullable().optional(), created_at: gitlabTime }),
  merge_request: z.object({ iid: id }).nullable().optional(),
});

// Jira names a field "toString": read own properties only, never the inherited Object.prototype method.
const own = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key) && typeof value[key] === 'string' ? value[key] : null;
const jiraItem = z.record(z.string(), z.unknown()).transform(item => ({ field: own(item, 'field'), to: own(item, 'to'), text: own(item, 'toString') }));
const jiraIssue = z.object({ key: z.string(), fields: z.object({ project: z.object({ key: z.string() }) }) });
const jiraUpdated = z.object({
  webhookEvent: z.literal('jira:issue_updated'), timestamp: id, user: z.object({ accountId: z.string() }),
  issue: jiraIssue,
  changelog: z.object({ id: z.union([z.string(), id]), items: z.array(jiraItem).max(50) }),
});
const jiraComment = z.object({
  webhookEvent: z.literal('comment_created'), timestamp: id, issue: jiraIssue,
  comment: z.object({ id: z.union([z.string(), id]), body: z.string(), author: z.object({ accountId: z.string() }) }),
});

/** A reference such as a Jira status "In Progress" becomes "In-Progress"; anything else is rejected. */
function reference(value: string) {
  return referenceName.parse(value.trim().replace(/\s+/g, '-').slice(0, 80));
}
function project(value: string) {
  return projectName.parse(value.toLowerCase());
}
/** Jira Cloud account ids look like "557058:f58131cb-…": keep them readable and valid, or fall back to a stable hash. */
function account(value: string) {
  const readable = referenceName.safeParse(value.trim().replace(/:/g, '-'));
  return readable.success ? readable.data : 'u-' + createHash('sha256').update(value).digest('hex').slice(0, 16);
}
/** Comment text enters agent prompts: unsafe text is replaced, never passed through. */
function comment(value: string, fallback: string) {
  const text = value.trim().slice(0, 300).trim();
  return plainInstruction.max(300).safeParse(text).success ? text : fallback;
}

type Change = { project: string; object: string; actor: string; revision: number; at: string; payload: ChangePayload };
function change(source: SourceKind, item: Change): RoutedEvent {
  return normalizeChange(source, item);
}

/** Parses a verified body. An empty list means a supported sender with an event type the relay does not route. */
export function parse(config: RelaySourceConfig, headers: IncomingHttpHeaders, body: unknown): RoutedEvent[] {
  const { source } = config;
  if (source === 'sentry') {
    if (header(headers, 'sentry-hook-resource') !== 'issue') return [];
    const hook = sentryHook.parse(body);
    return [normalizeIssue(sentryIssue.parse(hook.data.issue))];
  }
  if (source === 'gitlab') {
    const kind = header(headers, 'x-gitlab-event');
    // Short project names repeat across groups: only explicitly mapped full paths are routed.
    const path = gitlabBase.parse(body).project.path_with_namespace;
    const projects = config.projects ?? {};
    if (!Object.hasOwn(projects, path)) return [];
    const mapped = projects[path]!;
    if (kind === 'Note Hook') {
      const hook = gitlabNote.parse(body);
      const note = hook.object_attributes;
      if (note.noteable_type !== 'MergeRequest' || !hook.merge_request) return [];
      return [change('gitlab', {
        project: mapped, object: 'mr-' + hook.merge_request.iid, actor: reference(hook.user.username),
        revision: note.id, at: note.created_at,
        payload: { kind: 'mr.comment', id: 'note-' + note.id, text: comment(note.note, 'Новый комментарий в MR') },
      })];
    }
    if (kind === 'Merge Request Hook') {
      const hook = gitlabMerge.parse(body);
      const { action, iid, updated_at } = hook.object_attributes;
      const status = action === 'approved' ? 'approved' : action === 'merge' ? 'merged' : undefined;
      if (!status) return [];
      return [change('gitlab', {
        project: mapped, object: 'mr-' + iid, actor: reference(hook.user.username),
        revision: Math.floor(Date.parse(updated_at) / 1000), at: updated_at, payload: { kind: 'mr.review', status },
      })];
    }
    if (kind === 'Pipeline Hook') {
      const hook = gitlabPipeline.parse(body);
      const { id: pipeline, status, finished_at, created_at } = hook.object_attributes;
      if (!hook.merge_request || !['failed', 'success', 'running'].includes(status)) return [];
      return [change('gitlab', {
        project: mapped, object: 'mr-' + hook.merge_request.iid, actor: reference(hook.user.username),
        revision: pipeline, at: finished_at ?? created_at,
        payload: { kind: 'pipeline.status', status: status as 'failed' | 'success' | 'running' },
      })];
    }
    return [];
  }
  const kind = z.object({ webhookEvent: z.string() }).parse(body).webhookEvent;
  if (kind === 'jira:issue_updated') {
    const hook = jiraUpdated.parse(body);
    const base = {
      project: project(hook.issue.fields.project.key), object: reference(hook.issue.key), actor: account(hook.user.accountId),
      revision: Number(hook.changelog.id), at: new Date(hook.timestamp).toISOString(),
    };
    return hook.changelog.items.flatMap(item => {
      if (item.field === 'status' && item.text) return [change('jira', { ...base, payload: { kind: 'issue.status', status: reference(item.text) } })];
      if (item.field === 'assignee' && item.to) return [change('jira', { ...base, payload: { kind: 'issue.assignee', assignee: account(item.to) } })];
      return [];
    });
  }
  if (kind === 'comment_created') {
    const hook = jiraComment.parse(body);
    return [change('jira', {
      project: project(hook.issue.fields.project.key), object: reference(hook.issue.key), actor: account(hook.comment.author.accountId),
      revision: Number(hook.comment.id), at: new Date(hook.timestamp).toISOString(),
      payload: { kind: 'issue.comment', id: reference(String(hook.comment.id)), text: comment(hook.comment.body, 'Новый комментарий в задаче') },
    })];
  }
  return [];
}
