import { z } from 'zod';
import {
  factText, readingText, type FailedReading, type ObservationSubject, type ObservedFact, type ObservedFacts, type ReadFailure, type Reading,
} from '@flow/shared';

// S8-10: GitHub, GitLab, Jira and Grafana as an observation reads them. The transport is bound to the address the person
// named and to their sign-in when they allowed it; here are only the paths and what comes back. Nothing is written: the one
// POST runs the saved queries of a Grafana panel.
export interface ObserveRequest { path: string; query?: Array<[string, string]>; body?: unknown }
export interface ObserveResponse { status: number; headers: Record<string, string | undefined>; body: unknown }
export type ObserveTransport = (request: ObserveRequest) => Promise<ObserveResponse>;
type Subject<K extends ObservationSubject['kind']> = Extract<ObservationSubject, { kind: K }>;
/** What a rule needs beyond the first answer. Every extra request counts against the limit of the server. */
export type Wanted = ReadonlySet<ObservedFact | 'talk'>;

export class ReadRefused extends Error {
  constructor(readonly reason: ReadFailure, readonly retryAfter?: number) { super('Not read: ' + reason); }
}
export const failedReading = (error: ReadRefused): FailedReading =>
  ({ failed: error.reason, ...(error.retryAfter && { retryAfter: error.retryAfter }) });

function waitOf(headers: ObserveResponse['headers'], now: number) {
  const bounded = (seconds: number) => Number.isFinite(seconds) ? Math.min(86_400, Math.max(1, Math.ceil(seconds))) : undefined;
  const after = headers['retry-after']?.trim();
  if (after) return bounded(/^\d{1,6}$/.test(after) ? Number(after) : (Date.parse(after) - now) / 1000);
  const reset = Number(headers['x-ratelimit-reset'] ?? headers['ratelimit-reset']);
  return reset ? bounded(reset - now / 1000) : undefined;
}
/** Why a server gave nothing. GitHub answers 403 both to a spent limit and to a closed door: the headers tell them apart. */
export function refusal({ status, headers }: Pick<ObserveResponse, 'status' | 'headers'>, now = Date.now()): ReadRefused {
  if (status === 429 || (status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'])))
    return new ReadRefused('quota', waitOf(headers, now));
  if (status === 401 || status === 407) return new ReadRefused('signin');
  if (status === 403 || status === 451) return new ReadRefused('access');
  if (status === 404 || status === 410) return new ReadRefused('gone');
  if (status >= 500 || status === 408) return new ReadRefused('offline', waitOf(headers, now));
  return new ReadRefused('unsupported');
}
export async function ask<T extends z.ZodType>(transport: ObserveTransport, request: ObserveRequest, schema: T): Promise<z.infer<T>> {
  const response = await transport(request);
  if (response.status < 200 || response.status >= 300) throw refusal(response);
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) throw new ReadRefused('unsupported');
  return parsed.data;
}

export const oneLine = (value: unknown, max: number) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')
  .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, max).trim();
const block = (value: unknown, max: number) => (typeof value === 'string' ? value : '')
  .replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, ' ').trim().slice(0, max);
type Line = [name: string, value: unknown];
function reading(title: string, facts: Record<string, string | number | boolean | undefined>, lines: Line[], extra: string[] = []): Reading {
  const known: ObservedFacts = {};
  for (const [name, value] of Object.entries(facts)) if (value !== undefined && value !== '') known[name] = typeof value === 'string' ? value.slice(0, 300) : value;
  const text = [title, ...lines.flatMap(([name, value]) => oneLine(value, 300) ? [name + ': ' + oneLine(value, 300)] : []), ...extra.filter(Boolean)].join('\n');
  return { title: title.slice(0, 300), facts: known, text: text.slice(0, readingText) };
}
const person = z.looseObject({ login: z.string().optional(), username: z.string().optional(), name: z.string().nullish(), displayName: z.string().optional() }).nullish();
const nameOf = (value: z.infer<typeof person>) => oneLine(value?.displayName || value?.name || value?.login || value?.username, 100);
const optionalText = z.string().nullish();
const count = z.number().int().nonnegative();
const yes = (value: boolean | undefined | null) => value ? 'да' : '';

/** One word for all checks: a failure is news at once, success only when nothing runs any more. */
function together(states: Array<'success' | 'failure' | 'running' | undefined>) {
  const known = states.filter(state => state !== undefined);
  return known.includes('failure') ? 'failure' : known.includes('running') ? 'running' : known.length ? 'success' : 'none';
}

// ---- GitHub, always without a sign-in ---------------------------------------------------------------------------------
const checkRuns = z.looseObject({ total_count: count, check_runs: z.array(z.looseObject({ status: z.string(), conclusion: optionalText })) });
const combined = z.looseObject({ state: z.string(), total_count: count });
async function githubChecks(api: ObserveTransport, base: string, sha: string) {
  const states: Array<'success' | 'failure' | 'running' | undefined> = [];
  for (let page = 1; page <= 3; page++) {
    const runs = await ask(api, { path: `${base}/commits/${sha}/check-runs`, query: [['per_page', '100'], ['page', String(page)]] }, checkRuns);
    states.push(...runs.check_runs.map(run => run.status !== 'completed' ? 'running' : ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '') ? 'success' : 'failure'));
    if (states.length >= runs.total_count || !runs.check_runs.length) break;
  }
  const old = await ask(api, { path: `${base}/commits/${sha}/status` }, combined);
  if (old.total_count) states.push(old.state === 'success' ? 'success' : old.state === 'pending' ? 'running' : 'failure');
  return together(states);
}
const reviews = z.array(z.looseObject({ user: person, state: z.string() }));
async function githubReview(api: ObserveTransport, base: string, pull: string) {
  const last = new Map<string, string>();
  for (let page = 1; page <= 5; page++) {
    const items = await ask(api, { path: `${base}/pulls/${pull}/reviews`, query: [['per_page', '100'], ['page', String(page)]] }, reviews);
    for (const { user, state } of items) if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) last.set(nameOf(user), state);
    if (items.length < 100) break;
  }
  const states = [...last.values()];
  return states.includes('CHANGES_REQUESTED') ? 'changes' : states.includes('APPROVED') ? 'approved' : 'pending';
}
const comment = z.looseObject({ user: person, author: person, body: optionalText });
const talk = (items: z.infer<typeof comment>[]) => items.map(item => 'Комментарий · ' + (nameOf(item.user ?? item.author) || 'без имени') + '\n' + block(item.body, 1500));
async function githubTalk(api: ObserveTransport, base: string, item: string, total: number) {
  if (!total) return [];
  const query: ObserveRequest['query'] = [['per_page', '10'], ['page', String(Math.ceil(total / 10))]];
  return talk(await ask(api, { path: `${base}/issues/${item}/comments`, query }, z.array(comment)));
}
const pullBody = z.looseObject({
  number: count, title: z.string(), state: z.string(), merged: z.boolean().optional(), draft: z.boolean().optional(), comments: count.optional(),
  review_comments: count.optional(), commits: count.optional(), updated_at: optionalText, body: optionalText, user: person,
  head: z.looseObject({ sha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
});
const issueBody = z.looseObject({
  number: count, title: z.string(), state: z.string(), comments: count.optional(), updated_at: optionalText, body: optionalText, user: person,
  labels: z.array(z.union([z.string(), z.looseObject({ name: optionalText })])).optional(), assignees: z.array(person).nullish(),
});
const githubCommit = z.looseObject({
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  commit: z.looseObject({ message: z.string(), author: z.looseObject({ name: optionalText, date: optionalText }).nullish() }),
});
const releaseBody = z.looseObject({ tag_name: z.string(), name: optionalText, published_at: optionalText, body: optionalText, prerelease: z.boolean().optional() });

export async function githubReading(api: ObserveTransport, subject: Subject<'github'>, want: Wanted): Promise<Reading> {
  const base = 'repos/' + subject.repository;
  switch (subject.item) {
    case 'pull': {
      const pull = await ask(api, { path: `${base}/pulls/${subject.ref}` }, pullBody);
      const state = pull.merged ? 'merged' : pull.state, comments = (pull.comments ?? 0) + (pull.review_comments ?? 0);
      const review = want.has('review') ? await githubReview(api, base, subject.ref) : undefined;
      const checks = want.has('checks') ? await githubChecks(api, base, pull.head.sha) : undefined;
      return reading(`PR ${pull.number} · ${oneLine(pull.title, 250)}`,
        { state, draft: pull.draft, review, checks, comments, commit: pull.head.sha, updated: pull.updated_at ?? undefined }, [
          ['Состояние', factText('state', state)], ['Черновик', yes(pull.draft)], ['Проверка людьми', review && factText('review', review)],
          ['Автоматические проверки', checks && factText('checks', checks)], ['Комментарии', comments], ['Коммиты', pull.commits],
          ['Последний коммит', pull.head.sha.slice(0, 12)], ['Автор', nameOf(pull.user)], ['Репозиторий', subject.repository],
        ], [block(pull.body, 4000), ...want.has('talk') ? await githubTalk(api, base, subject.ref, pull.comments ?? 0) : []]);
    }
    case 'issue': {
      const issue = await ask(api, { path: `${base}/issues/${subject.ref}` }, issueBody);
      return reading(`Задача ${issue.number} · ${oneLine(issue.title, 250)}`,
        { state: issue.state, comments: issue.comments, updated: issue.updated_at ?? undefined }, [
          ['Состояние', factText('state', issue.state)], ['Метки', issue.labels?.map(label => typeof label === 'string' ? label : label.name).filter(Boolean).join(', ')],
          ['Исполнители', issue.assignees?.map(nameOf).filter(Boolean).join(', ')], ['Комментарии', issue.comments], ['Автор', nameOf(issue.user)],
          ['Репозиторий', subject.repository],
        ], [block(issue.body, 4000), ...want.has('talk') ? await githubTalk(api, base, subject.ref, issue.comments ?? 0) : []]);
    }
    case 'branch': {
      const commit = await ask(api, { path: `${base}/commits/${subject.ref.split('/').map(encodeURIComponent).join('/')}` }, githubCommit);
      const checks = want.has('checks') ? await githubChecks(api, base, commit.sha) : undefined;
      const name = subject.ref === 'HEAD' ? 'Основная ветка' : 'Ветка ' + subject.ref;
      return reading(`${name} · ${oneLine(commit.commit.message.split('\n')[0], 200)}`, { commit: commit.sha, checks }, [
        ['Последний коммит', commit.sha.slice(0, 12)], ['Автор', commit.commit.author?.name], ['Дата', commit.commit.author?.date],
        ['Автоматические проверки', checks && factText('checks', checks)], ['Репозиторий', subject.repository]], [block(commit.commit.message, 4000)]);
    }
    case 'release': {
      const path = subject.ref === 'latest' ? 'latest' : 'tags/' + subject.ref.split('/').map(encodeURIComponent).join('/');
      try {
        const release = await ask(api, { path: `${base}/releases/${path}` }, releaseBody);
        return reading(`Релиз ${oneLine(release.name || release.tag_name, 250)}`, { state: 'published', tag: oneLine(release.tag_name, 200) }, [
          ['Состояние', factText('state', 'published')], ['Метка', release.tag_name], ['Предварительный', yes(release.prerelease)], ['Опубликован', release.published_at],
          ['Репозиторий', subject.repository]], [block(release.body, 12_000)]);
      } catch (error) {
        // No release yet is what the person waits for, not a wrong address.
        if (!(error instanceof ReadRefused) || error.reason !== 'gone') throw error;
        await ask(api, { path: base }, z.looseObject({ full_name: z.string() }));
        return reading(subject.ref === 'latest' ? 'Релизов пока нет' : `Релиза ${subject.ref} пока нет`, { state: 'none' }, [['Репозиторий', subject.repository]]);
      }
    }
  }
}

// ---- GitLab ---------------------------------------------------------------------------------------------------------
const gitlabStatus = (status: string | null | undefined) => !status ? undefined : status === 'success' || status === 'skipped' || status === 'manual' ? 'success' as const :
  status === 'failed' || status === 'canceled' ? 'failure' as const : 'running' as const;
const requestBody = z.looseObject({
  iid: count, title: z.string(), state: z.string(), draft: z.boolean().optional(), user_notes_count: count.optional(), sha: optionalText,
  updated_at: optionalText, description: optionalText, author: person, head_pipeline: z.looseObject({ status: optionalText }).nullish(),
});
const gitlabIssue = z.looseObject({
  iid: count, title: z.string(), state: z.string(), user_notes_count: count.optional(), updated_at: optionalText, description: optionalText, author: person,
  labels: z.array(z.string()).optional(), assignees: z.array(person).nullish(),
});
const gitlabCommit = z.looseObject({ id: z.string().regex(/^[0-9a-f]{40,64}$/), title: optionalText, message: optionalText, author_name: optionalText, committed_date: optionalText });
export async function gitlabReading(api: ObserveTransport, subject: Subject<'gitlab'>, want: Wanted): Promise<Reading> {
  const base = 'api/v4/projects/' + encodeURIComponent(subject.project);
  const notes = async (path: string) => want.has('talk') ? talk((await ask(api, { path: path + '/notes', query: [['sort', 'desc'], ['order_by', 'created_at'], ['per_page', '10']] },
    z.array(comment.extend({ system: z.boolean().optional() })))).filter(note => !note.system).reverse()) : [];
  try {
    switch (subject.item) {
      case 'merge_request': {
        const path = `${base}/merge_requests/${subject.ref}`;
        const item = await ask(api, { path }, requestBody);
        const state = item.state === 'opened' ? 'open' : item.state;
        const checks = gitlabStatus(item.head_pipeline?.status) ?? 'none';
        let review: string | undefined;
        if (want.has('review')) {
          const approvals = await ask(api, { path: path + '/approvals' }, z.looseObject({ approved: z.boolean().optional(), approved_by: z.array(z.unknown()).optional() }));
          // A project without required approvals counts itself approved at once: then only a person's own approval counts.
          review = approvals.approved_by?.length && approvals.approved !== false ? 'approved' : 'pending';
        }
        return reading(`MR ${item.iid} · ${oneLine(item.title, 250)}`,
          { state, draft: item.draft, review, checks, comments: item.user_notes_count, commit: item.sha ?? undefined, updated: item.updated_at ?? undefined }, [
            ['Состояние', factText('state', state)], ['Черновик', yes(item.draft)], ['Проверка людьми', review && factText('review', review)],
            ['Автоматические проверки', factText('checks', checks)], ['Комментарии', item.user_notes_count], ['Последний коммит', item.sha?.slice(0, 12)],
            ['Автор', nameOf(item.author)], ['Проект', subject.project]], [block(item.description, 4000), ...await notes(path)]);
      }
      case 'issue': {
        const path = `${base}/issues/${subject.ref}`;
        const item = await ask(api, { path }, gitlabIssue);
        const state = item.state === 'opened' ? 'open' : item.state;
        return reading(`Задача ${item.iid} · ${oneLine(item.title, 250)}`, { state, comments: item.user_notes_count, updated: item.updated_at ?? undefined }, [
          ['Состояние', factText('state', state)], ['Метки', item.labels?.join(', ')], ['Исполнители', item.assignees?.map(nameOf).filter(Boolean).join(', ')],
          ['Комментарии', item.user_notes_count], ['Автор', nameOf(item.author)], ['Проект', subject.project]], [block(item.description, 4000), ...await notes(path)]);
      }
      case 'pipeline': {
        const item = await ask(api, { path: `${base}/pipelines/${subject.ref}` }, z.looseObject({ id: count, status: z.string(), ref: optionalText, sha: optionalText }));
        const checks = gitlabStatus(item.status) ?? 'none';
        return reading(`Сборка ${item.id}${item.ref ? ' · ' + oneLine(item.ref, 200) : ''}`, { checks, status: item.status, commit: item.sha ?? undefined }, [
          ['Автоматические проверки', factText('checks', checks)], ['Статус', item.status], ['Последний коммит', item.sha?.slice(0, 12)], ['Проект', subject.project]]);
      }
      case 'branch': {
        const { commit } = await ask(api, { path: `${base}/repository/branches/${encodeURIComponent(subject.ref)}` }, z.looseObject({ commit: gitlabCommit }));
        const checks = want.has('checks') ? gitlabStatus((await ask(api, { path: `${base}/repository/commits/${commit.id}` },
          z.looseObject({ status: optionalText }))).status) ?? 'none' : undefined;
        return reading(`Ветка ${subject.ref} · ${oneLine(commit.title, 200)}`, { commit: commit.id, checks }, [
          ['Последний коммит', commit.id.slice(0, 12)], ['Автор', commit.author_name], ['Дата', commit.committed_date],
          ['Автоматические проверки', checks && factText('checks', checks)], ['Проект', subject.project]], [block(commit.message, 4000)]);
      }
    }
  } catch (error) { throw hiddenDoor(error, subject.login); }
}
/** GitLab and Jira answer «not found» to a stranger about what is closed to them. */
function hiddenDoor(error: unknown, login: boolean) {
  return error instanceof ReadRefused && error.reason === 'gone' && !login ? new ReadRefused('signin') : error;
}

// ---- Jira ---------------------------------------------------------------------------------------------------------------
const named = z.looseObject({ name: optionalText, displayName: optionalText }).nullish();
const jiraIssue = z.looseObject({
  key: z.string(), fields: z.looseObject({
    summary: z.string(), status: named, issuetype: named, priority: named, assignee: named, resolution: named, updated: optionalText, description: z.unknown().optional(),
    comment: z.looseObject({ total: count.optional(), comments: z.array(z.looseObject({ author: named, body: z.unknown().optional() })).optional() }).nullish(),
  }),
});
export async function jiraReading(api: ObserveTransport, subject: Subject<'jira'>, want: Wanted): Promise<Reading> {
  try {
    const { key, fields } = await ask(api, { path: 'rest/api/2/issue/' + subject.issue,
      query: [['fields', 'summary,status,issuetype,priority,assignee,resolution,updated,description,comment']] }, jiraIssue);
    const name = (value: z.infer<typeof named>) => oneLine(value?.displayName || value?.name, 100);
    const status = oneLine(fields.status?.name, 100), assignee = name(fields.assignee), resolution = name(fields.resolution);
    const comments = fields.comment?.total ?? fields.comment?.comments?.length;
    return reading(`${oneLine(key, 40)} · ${oneLine(fields.summary, 250)}`,
      { status, assignee, resolution, priority: name(fields.priority), comments, updated: fields.updated ?? undefined }, [
        ['Статус', status], ['Исполнитель', assignee || 'не назначен'], ['Решение', resolution], ['Тип', name(fields.issuetype)], ['Приоритет', name(fields.priority)],
        ['Комментарии', comments]], [block(fields.description, 4000), ...want.has('talk') ? (fields.comment?.comments ?? []).slice(-10)
        .map(item => 'Комментарий · ' + (name(item.author) || 'без имени') + '\n' + block(item.body, 1500)) : []]);
  } catch (error) { throw hiddenDoor(error, subject.login); }
}
