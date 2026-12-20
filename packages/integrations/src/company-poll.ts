import { z } from 'zod';
import {
  credentialLiteral, defaultPollLimits, serviceOrigin, pollLimits, projectName, sentryIssue, sourcePage, visibleField,
  type ChangePayload, type PollLimits, type PollableConnection, type SentryIssue, type SourceChange, type SourceKind, type SourcePage,
} from '@flow/shared';
import {
  ApiFailure, call, change, commentText, isAfter, numericId, pack, readPosition, referenceOf, serverTime, timestamp, writePosition,
  type ApiResponse, type ApiTransport, type Position, type Scan, type Unit,
} from './company-api.js';
import { gitlabPipelineStatus } from './company-gitlab.js';

// Readers of Sentry, GitLab and Jira of the company (S6-06). Each one turns "what changed since
// the cursor" into a source page for sourcePoller. The cursor moves only between objects in the
// order (time, id), so a poll after sleep, a restart or a failed request starts where the last
// committed page ended. Re-reading an object yields the same revisions, and routing drops repeats.
export type CompanyReader = (after: string | null) => Promise<SourcePage>;
export interface ReaderOptions { transport: ApiTransport; limits?: PollLimits; now?: () => number }

const iso = (at: number) => new Date(at).toISOString();
const seconds = (at: number) => iso(at).slice(0, 19);
function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiFailure('incompatible');
  return result.data;
}

const fresh = (at: number): Position => ({ at, id: 0, since: at });
/** The first poll only learns the server's clock: history before the connection is not replayed. */
function baseline(source: SourceKind, response: ApiResponse, limits: PollLimits, local: number) {
  const until = serverTime(response, local) - limits.settleSeconds * 1000;
  return sourcePage.parse({ source, next: writePosition(fresh(until)), more: false });
}
function page(source: SourceKind, scan: Scan<SourceChange>, position: Position) {
  const { items, next, more } = pack(scan, position);
  return sourcePage.parse({ source, next, more, changes: items });
}

// Jira Server and Data Center, REST API 2. JQL compares dates to the minute in the user's
// time zone, so the reader asks for a relative window and filters to the millisecond itself.
const jiraUser = z.looseObject({ name: z.string().optional(), key: z.string().optional() }).nullish();
const jiraIssue = z.looseObject({
  id: z.string(), key: z.string().regex(/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/),
  fields: z.looseObject({
    updated: z.string(),
    comment: z.looseObject({ comments: z.array(z.looseObject({
      id: z.string(), author: jiraUser, body: z.string().nullish(), created: z.string(),
    })) }).optional(),
  }),
  changelog: z.looseObject({ histories: z.array(z.looseObject({
    id: z.string(), author: jiraUser, created: z.string(),
    items: z.array(z.looseObject({ field: z.string(), to: z.string().nullish(), toString: z.string().nullish() })),
  })) }).optional(),
});
const jiraSearch = z.looseObject({ startAt: z.int().nonnegative(), total: z.int().nonnegative(), issues: z.array(jiraIssue) });
type JiraIssue = z.infer<typeof jiraIssue>;
const actorOf = (user: z.infer<typeof jiraUser>) => referenceOf(user?.name ?? user?.key, 'user');

function jiraChanges(issue: JiraIssue, since: number, updated: number) {
  const project = projectName.parse(issue.key.split('-')[0]!.toLowerCase());
  const changes: SourceChange[] = [];
  const add = (revision: number, at: number, actor: string, payload: ChangePayload) =>
    changes.push(change({ project, object: issue.key, actor, revision, at: iso(at), payload }));
  for (const history of issue.changelog?.histories ?? []) {
    const at = timestamp(history.created);
    if (at < since || at > updated) continue;
    const revision = numericId(history.id);
    for (const item of history.items) {
      const value = (fallback: string) => referenceOf(item.toString, item.to ? fallback + '-' + referenceOf(item.to, 'value') : 'empty');
      if (item.field === 'status') add(revision, at, actorOf(history.author), { kind: 'issue.status', status: value('status') });
      else if (item.field === 'assignee')
        add(revision, at, actorOf(history.author), { kind: 'issue.assignee', assignee: item.to ? referenceOf(item.to, 'user') : 'unassigned' });
      else {
        // A field whose name marks a secret is not watched at all.
        const field = visibleField.safeParse(referenceOf(item.field, 'field'));
        if (field.success) add(revision, at, actorOf(history.author), { kind: 'issue.field', field: field.data, value: value('value') });
      }
    }
  }
  for (const comment of issue.fields.comment?.comments ?? []) {
    const at = timestamp(comment.created);
    if (at < since || at > updated) continue;
    const id = numericId(comment.id);
    add(id, at, actorOf(comment.author), { kind: 'issue.comment', id: 'comment-' + id, text: commentText(comment.body) });
  }
  return changes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.revision - b.revision);
}

export function jiraReader(connection: { projects: string[]; polling?: PollLimits }, options: ReaderOptions): CompanyReader {
  const limits = pollLimits.parse(options.limits ?? connection.polling ?? defaultPollLimits);
  const clock = options.now ?? Date.now;
  const keys = connection.projects.map(key => '"' + key + '"').join(', ');
  let skew = 0;
  const search = (jql: string, startAt: number, maxResults: number, local: number) => call(options.transport, {
    path: 'rest/api/2/search',
    query: [['jql', jql], ['startAt', String(startAt)], ['maxResults', String(maxResults)], ['fields', 'updated,comment'], ['expand', 'changelog']],
  }, local);
  return async after => {
    const local = clock();
    const position = readPosition(after);
    if (!position) {
      const response = await search(`project in (${keys})`, 0, 0, local);
      return baseline('jira', response, limits, local);
    }
    // Five spare minutes cover the clocks and the minute rounding of JQL.
    const minutes = Math.max(1, Math.ceil((local + skew - position.at) / 60_000) + 5);
    const jql = `project in (${keys}) AND updated >= "-${minutes}m" ORDER BY updated ASC, key ASC`;
    const units: Unit<SourceChange>[] = [];
    let until = 0, seen = 0, count = 0, complete = false, last: string | undefined, waiting: number | undefined;
    for (let index = 0; index < limits.maxPages && !complete && count <= 100; index++) {
      // Pages overlap by one issue: if the first one is not the last one seen, the list shifted
      // under us, and the scan stops before anything it could have skipped.
      const start = Math.max(0, seen - 1);
      const response = await search(jql, start, limits.pageSize, local);
      if (!index) {
        const server = serverTime(response, local);
        skew = server - local;
        until = server - limits.settleSeconds * 1000;
      }
      const body = parse(jiraSearch, response.body);
      if (index && body.issues[0]?.id !== last) break;
      for (const issue of index ? body.issues.slice(1) : body.issues) {
        seen++;
        last = issue.id;
        const at = timestamp(issue.fields.updated), id = numericId(issue.id);
        if (at >= until) {
          // Still settling: read next time, and the next pass must start early enough for it.
          const first = jiraChanges(issue, position.since, Infinity)[0];
          if (first) waiting = Math.min(waiting ?? Infinity, Date.parse(first.at));
          continue;
        }
        if (!isAfter(at, id, position)) continue;
        const items = jiraChanges(issue, position.since, at);
        units.push({ at, id, items });
        count += items.length;
      }
      if (body.issues.length < limits.pageSize || start + body.issues.length >= body.total) complete = true;
    }
    return page('jira', { units, complete, until, waiting }, position);
  };
}

// GitLab self-hosted, REST API v4. Merge requests of every project the token sees, oldest change
// first; the next request starts at the last time seen, so a list that shifts loses nothing.
const gitlabUser = z.looseObject({ username: z.string() }).nullish();
const gitlabMr = z.looseObject({
  id: z.int().positive(), iid: z.int().positive(), project_id: z.int().positive(),
  updated_at: z.string(), state: z.string(), merged_at: z.string().nullish(), merged_by: gitlabUser,
  references: z.looseObject({ full: z.string() }),
});
const gitlabNote = z.looseObject({
  id: z.int().positive(), body: z.string().nullish(), system: z.boolean(), created_at: z.string(), author: gitlabUser,
});
type GitlabMr = z.infer<typeof gitlabMr>;
const gitlabPipeline = z.looseObject({
  id: z.int().positive(), ref: z.string(), status: z.string(), created_at: z.string(), updated_at: z.string(), user: gitlabUser,
});
type GitlabPipeline = z.infer<typeof gitlabPipeline>;
export function gitlabProjectName(path: string) {
  const slug = path.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '');
  return projectName.parse(slug.length > 64 ? slug.slice(-64).replace(/^[^a-z0-9]+/, '') : slug);
}

export function gitlabReader(connection: { projects: string[]; polling?: PollLimits }, options: ReaderOptions): CompanyReader {
  const limits = pollLimits.parse(options.limits ?? connection.polling ?? defaultPollLimits);
  const clock = options.now ?? Date.now;
  const watched = new Set(connection.projects.map(path => path.toLowerCase()));
  const list = (since: number, local: number) => call(options.transport, {
    path: 'api/v4/merge_requests',
    query: [['scope', 'all'], ['state', 'all'], ['updated_after', iso(since)], ['order_by', 'updated_at'], ['sort', 'asc'],
      ['per_page', String(limits.pageSize)]],
  }, local);
  async function changes(mr: GitlabMr, path: string, since: number, updated: number, local: number) {
    const project = gitlabProjectName(path);
    const object = 'mr-' + mr.iid;
    const result = new Map<string, SourceChange>();
    const add = (key: string, revision: number, at: number, actor: string, payload: ChangePayload) =>
      result.set(key, change({ project, object, actor, revision, at: iso(at), payload }));
    for (let index = 1; index <= limits.maxPages; index++) {
      const response = await call(options.transport, {
        path: `api/v4/projects/${mr.project_id}/merge_requests/${mr.iid}/notes`,
        query: [['sort', 'desc'], ['order_by', 'created_at'], ['per_page', '100'], ['page', String(index)]],
      }, local);
      const notes = parse(z.array(gitlabNote), response.body);
      for (const note of notes) {
        const at = timestamp(note.created_at);
        if (at < since || at > updated) continue;
        const actor = referenceOf(note.author?.username, 'user');
        const body = note.body?.trim() ?? '';
        if (!note.system) add('note:' + note.id, note.id, at, actor, { kind: 'mr.comment', id: 'note-' + note.id, text: commentText(body) });
        else if (/^approved this merge request$/i.test(body)) add('note:' + note.id, note.id, at, actor, { kind: 'mr.review', status: 'approved' });
        else if (/^requested changes\b/i.test(body)) add('note:' + note.id, note.id, at, actor, { kind: 'mr.review', status: 'changesRequested' });
      }
      const oldest = notes.at(-1);
      if (notes.length < 100 || !oldest || timestamp(oldest.created_at) < since) break;
    }
    if (mr.state === 'merged' && mr.merged_at) {
      const at = timestamp(mr.merged_at);
      if (at >= since && at <= updated) add('merged', mr.id, at, referenceOf(mr.merged_by?.username, 'user'), { kind: 'mr.review', status: 'merged' });
    }
    return [...result.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.revision - b.revision);
  }
  const ids = new Map<string, number>();
  async function projectId(path: string, local: number) {
    const known = ids.get(path);
    if (known) return known;
    const response = await call(options.transport, { path: 'api/v4/projects/' + encodeURIComponent(path), query: [] }, local);
    const id = parse(z.looseObject({ id: z.int().positive() }), response.body).id;
    ids.set(path, id);
    return id;
  }
  /** A pipeline as watches see it: on its merge request, or on its branch. */
  function pipelineChange(pipeline: GitlabPipeline, path: string): SourceChange | undefined {
    const status = gitlabPipelineStatus(pipeline.status);
    if (!status) return undefined;
    const request = /^refs\/merge-requests\/([1-9][0-9]{0,9})\/(?:head|merge|train)$/.exec(pipeline.ref)?.[1];
    // A running pipeline keeps updating; its start is the moment that stays the same.
    const at = timestamp(status === 'running' ? pipeline.created_at : pipeline.updated_at);
    return change({ project: gitlabProjectName(path), object: request ? 'mr-' + request : referenceOf('branch-' + pipeline.ref, 'branch'),
      actor: referenceOf(pipeline.user?.username, 'gitlab'), revision: pipeline.id, at: iso(at), payload: { kind: 'pipeline.status', status } });
  }
  const later = (a: Position, b: Position) => isAfter(a.at, a.id, b);
  return async after => {
    const local = clock();
    const position = readPosition(after);
    if (!position) return baseline('gitlab', await list(local, local), limits, local);
    const units: Unit<SourceChange>[] = [];
    const horizons: Position[] = [];
    let until = Infinity, waiting: number | undefined;
    const settle = (response: ApiResponse) => {
      if (until === Infinity) until = serverTime(response, local) - limits.settleSeconds * 1000;
      return response;
    };
    let count = 0, complete = false, from: Position = position;
    for (let index = 0; index < limits.maxPages && !complete && count <= 100; index++) {
      const response = settle(await list(from.at, local));
      const mrs = parse(z.array(gitlabMr), response.body);
      let moved = false;
      for (const mr of mrs) {
        const at = timestamp(mr.updated_at), id = mr.id;
        if (!isAfter(at, id, from)) continue;
        from = { at, id, since: position.since };
        moved = true;
        const path = mr.references.full.split('!')[0]!;
        const mine = watched.has(path.toLowerCase());
        if (at >= until) {
          // Still settling: read next time, and the next pass must start early enough for it.
          const first = mine ? (await changes(mr, path, position.since, Infinity, local))[0] : undefined;
          if (first) waiting = Math.min(waiting ?? Infinity, Date.parse(first.at));
          continue;
        }
        if (!mine) { units.push({ at, id, items: [] }); continue; }
        const items = await changes(mr, path, position.since, at, local);
        units.push({ at, id, items });
        count += items.length;
      }
      if (mrs.length < limits.pageSize) complete = true;
      else if (!moved) break;
    }
    // A list that stopped early bounds the cursor, unless it already reached the settle line.
    if (!complete && from.at < until) horizons.push(from);
    // Pipeline statuses change without touching their merge request: a list per project.
    for (const path of connection.projects) {
      const id = await projectId(path, local);
      let ended = false, last: Position = position;
      for (let index = 0; index < limits.maxPages && !ended; index++) {
        const response = settle(await call(options.transport, { path: `api/v4/projects/${id}/pipelines`, query: [
          ['updated_after', iso(last.at)], ['order_by', 'updated_at'], ['sort', 'asc'], ['per_page', String(limits.pageSize)]] }, local));
        const pipelines = parse(z.array(gitlabPipeline), response.body);
        let moved = false;
        for (const pipeline of pipelines) {
          const at = timestamp(pipeline.updated_at);
          if (!isAfter(at, pipeline.id, last)) continue;
          last = { at, id: pipeline.id, since: position.since };
          moved = true;
          if (at >= until) continue;
          const item = pipelineChange(pipeline, path);
          units.push({ at, id: pipeline.id, items: item ? [item] : [] });
        }
        if (pipelines.length < limits.pageSize) ended = true;
        else if (!moved) break;
      }
      if (!ended && last.at < until) horizons.push(last);
    }
    const horizon = horizons.sort((a, b) => later(a, b) ? 1 : later(b, a) ? -1 : 0)[0];
    return page('gitlab', { units, complete: !horizon, until, waiting, horizon }, position);
  };
}

// Sentry self-hosted, API 0: new issues of the watched projects by first-seen time. Sentry lists
// them newest first, so the reader narrows the time window until the whole window fits its budget.
const sentryApiIssue = z.looseObject({
  id: z.string(), shortId: z.string(), title: z.string(), level: z.string(), status: z.string(),
  firstSeen: z.string(), lastSeen: z.string(), project: z.looseObject({ slug: z.string() }),
});
function sentryProjection(issue: z.infer<typeof sentryApiIssue>): SentryIssue | undefined {
  const [prefix, ...rest] = issue.shortId.toUpperCase().split('-');
  const suffix = rest.pop();
  const shortId = [prefix, ...rest].join('').replace(/[^A-Z0-9]/g, '').slice(0, 20) + '-' + (suffix ?? '').replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const level = ['debug', 'info', 'warning', 'error', 'fatal'].includes(issue.level) ? issue.level : 'error';
  const status = issue.status === 'resolved' ? 'resolved' : ['ignored', 'muted', 'archived'].includes(issue.status) ? 'ignored' : 'unresolved';
  // A title that looks like a secret would stop the whole page at routing, so it is replaced.
  const plain = issue.title.trim().slice(0, 320);
  const title = plain && !credentialLiteral(plain) ? plain : 'Ошибка ' + shortId;
  const result = sentryIssue.safeParse({
    id: issue.id, shortId, level, status, title, firstSeen: iso(timestamp(issue.firstSeen)), lastSeen: iso(timestamp(issue.lastSeen)),
    project: { slug: issue.project.slug },
  });
  return result.success ? result.data : undefined;
}
function nextCursor(link: string | undefined) {
  for (const part of (link ?? '').split(',')) {
    if (!/rel="next"/.test(part) || !/results="true"/.test(part)) continue;
    const cursor = /cursor="([^"]{1,64})"/.exec(part)?.[1];
    if (cursor && /^[0-9:]+$/.test(cursor)) return cursor;
  }
  return undefined;
}

export function sentryReader(connection: { organization: string; projects: string[]; polling?: PollLimits; origin?: string }, options: ReaderOptions) {
  const limits = pollLimits.parse(options.limits ?? connection.polling ?? defaultPollLimits);
  const clock = options.now ?? Date.now;
  const watched = new Set(connection.projects);
  const base = `api/0/organizations/${connection.organization}/`;
  // The link is built from the connection's address, never taken from the answer.
  const link = connection.origin ? (id: string) => new URL(`organizations/${connection.organization}/issues/${id}/`, serviceOrigin.parse(connection.origin)).href : undefined;
  let projects: string[] | undefined;
  let skew = 0;
  const clocked = (response: ApiResponse, local: number) => { skew = serverTime(response, local) - local; return response; };
  async function ids(local: number) {
    if (projects) return { projects, response: undefined };
    const response = clocked(await call(options.transport, { path: base + 'projects/', query: [['per_page', '100']] }, local), local);
    const found = parse(z.array(z.looseObject({ id: z.string(), slug: z.string() })), response.body)
      .filter(project => watched.has(project.slug));
    // A watched project the token cannot see would silently never report anything.
    if (found.length !== watched.size) throw new ApiFailure('permissions');
    projects = found.map(project => String(numericId(project.id)));
    return { projects, response };
  }
  /** Every issue first seen in [from, to), or undefined when the window does not fit the budget. */
  async function window(list: string[], from: number, to: number, local: number) {
    const issues: SentryIssue[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < limits.maxPages; index++) {
      const response = clocked(await call(options.transport, { path: base + 'issues/', query: [
        ...list.map((id): [string, string] => ['project', id]),
        ['query', `firstSeen:>=${seconds(from)} firstSeen:<${seconds(to)}`], ['sort', 'new'],
        ['start', iso(from)], ['end', iso(local + 60_000)], ['limit', String(limits.pageSize)],
        ...(cursor ? [['cursor', cursor] as [string, string]] : []),
      ] }, local), local);
      for (const raw of parse(z.array(sentryApiIssue), response.body)) {
        if (!watched.has(raw.project.slug)) continue;
        const issue = sentryProjection(raw);
        if (issue) issues.push(issue);
      }
      cursor = nextCursor(response.headers.link);
      if (!cursor) return issues;
    }
    return undefined;
  }
  return async (after: string | null) => {
    const local = clock();
    const position = readPosition(after);
    const known = await ids(local);
    if (!position) {
      if (known.response) return baseline('sentry', known.response, limits, local);
      return sourcePage.parse({ source: 'sentry', next: writePosition(fresh(local + skew - limits.settleSeconds * 1000)), more: false });
    }
    const until = local + skew - limits.settleSeconds * 1000;
    const from = Math.floor(position.at / 1000) * 1000;
    let to = Math.ceil(until / 1000) * 1000;
    let issues: SentryIssue[] | undefined;
    while (to > from) {
      issues = await window(known.projects, from, to, local);
      if (issues) break;
      const half = Math.ceil((from + (to - from) / 2) / 1000) * 1000;
      if (half >= to) throw new Error('Stalled company cursor');
      to = half;
    }
    const units = (issues ?? []).map(issue => ({ at: Date.parse(issue.firstSeen), id: numericId(issue.id), items: [issue] }));
    const { items, next, more } = pack({ units, complete: true, until: Math.min(to, until) }, position);
    return sourcePage.parse({ source: 'sentry', next, more: more || to < Math.ceil(until / 1000) * 1000, issues: items,
      ...(link && items.length && { links: Object.fromEntries(items.map(issue => [issue.id, link(issue.id)])) }) });
  };
}

/** The reader for one company connection. */
export function companyReader(connection: PollableConnection, options: ReaderOptions): CompanyReader {
  switch (connection.kind) {
    case 'jira': return jiraReader(connection, options);
    case 'gitlab': return gitlabReader(connection, options);
    case 'sentry': return sentryReader(connection, options);
  }
}
