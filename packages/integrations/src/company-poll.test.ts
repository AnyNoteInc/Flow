import { expect, it } from 'vitest';
import type { RoutedEvent, SourceKind } from '@flow/shared';
import { RetryLater } from './batches.js';
import { sourcePoller } from './events.js';
import { normalizeIssue } from './sentry.js';
import { ApiFailure, call, commentText, type ApiRequest, type ApiResponse } from './company-api.js';
import { gitlabReader, jiraReader, sentryReader, type CompanyReader } from './company-poll.js';
import jiraSearch from './fixtures/company/jira-search.json' with { type: 'json' };
import gitlabMrs from './fixtures/company/gitlab-merge-requests.json' with { type: 'json' };
import gitlabNotes from './fixtures/company/gitlab-notes.json' with { type: 'json' };
import gitlabPipelines from './fixtures/company/gitlab-pipelines.json' with { type: 'json' };
import sentryProjects from './fixtures/company/sentry-projects.json' with { type: 'json' };
import sentryIssues from './fixtures/company/sentry-issues.json' with { type: 'json' };

// Recorded responses of Jira Data Center, GitLab and Sentry, replayed by small servers that keep
// the systems' order, paging and filters. Nothing here reaches a network.
const start = Date.parse('2026-12-20T07:00:00Z');
const clone = <T>(value: T): T => structuredClone(value);
const ok = (now: number, body: unknown, headers: Record<string, string> = {}): ApiResponse =>
  ({ status: 200, headers: { date: new Date(now).toUTCString(), ...headers }, body });
const limits = { pageSize: 10, maxPages: 3, settleSeconds: 30 };
type Failure = ApiResponse | Error;

/** A clock, an injected failure queue and a log of requests shared by every fake server. */
function server(handle: (request: ApiRequest, now: number) => ApiResponse) {
  const state = { now: start, failures: [] as Failure[], requests: [] as ApiRequest[],
    /** Fails the first request for which this returns true. */
    trap: undefined as undefined | { when: (request: ApiRequest) => boolean; failure?: Failure; effect?: () => void } };
  return Object.assign(state, {
    async transport(request: ApiRequest) {
      state.requests.push(request);
      if (state.trap?.when(request)) {
        const { failure, effect } = state.trap;
        state.trap = undefined;
        effect?.();
        if (failure instanceof Error) throw failure;
        if (failure) return failure;
      }
      const failure = state.failures.shift();
      if (failure instanceof Error) throw failure;
      return failure ?? handle(request, state.now);
    },
  });
}
const param = (request: ApiRequest, name: string) => request.query.find(([key]) => key === name)?.[1];

function jiraTime(at: number) {
  return new Date(at + 3 * 3_600_000).toISOString().replace('Z', '+0300');
}
type JiraIssue = (typeof jiraSearch.issues)[number];
function jiraServer() {
  const issues = new Map<string, JiraIssue>();
  let revision = 50_000;
  const fake = server((request, now) => {
    const jql = param(request, 'jql')!;
    const minutes = Number(/updated >= "-(\d+)m"/.exec(jql)?.[1] ?? 1e9);
    const from = Math.floor((now - minutes * 60_000) / 60_000) * 60_000;
    const list = [...issues.values()].filter(issue => Date.parse(issue.fields.updated.replace(/(\d{2})(\d{2})$/, '$1:$2')) >= from)
      .sort((a, b) => a.fields.updated.localeCompare(b.fields.updated) || a.key.localeCompare(b.key));
    const startAt = Number(param(request, 'startAt')), max = Number(param(request, 'maxResults'));
    return ok(now, { startAt, maxResults: max, total: list.length, issues: clone(list.slice(startAt, startAt + max)) });
  });
  /** One change on an issue at the server's current time; returns its identity as the poller reports it. */
  function act(key: string, kind: 'status' | 'comment', at = fake.now) {
    const number = Number(key.split('-')[1]);
    const issue = issues.get(key) ?? { ...clone(jiraSearch.issues[0]!), id: String(10_000 + number), key,
      fields: { updated: '', comment: { ...clone(jiraSearch.issues[0]!.fields.comment), comments: [] } },
      changelog: { ...clone(jiraSearch.issues[0]!.changelog), histories: [] } };
    const id = String(++revision);
    if (kind === 'status') issue.changelog.histories.push({ id, author: { name: 'petrova', key: 'u1', displayName: 'Анна' }, created: jiraTime(at),
      items: [{ field: 'status', fieldtype: 'jira', from: '1', fromString: 'Open', to: '3', toString: 'Done' }] });
    else issue.fields.comment.comments.push({ ...clone(jiraSearch.issues[0]!.fields.comment.comments[0]!), id, body: 'Проверено ' + id,
      created: jiraTime(at), updated: jiraTime(at) });
    issue.fields.updated = jiraTime(at);
    issues.set(key, issue);
    return key + '#' + id;
  }
  return Object.assign(fake, { act });
}

function gitlabServer() {
  const mrs = new Map<number, (typeof gitlabMrs)[number]>();
  const notes = new Map<number, Array<(typeof gitlabNotes)[number]>>();
  const pipelines = new Map<number, (typeof gitlabPipelines)[number]>();
  let noteId = 70_000;
  let pipelineId = 90_000;
  const fake = server((request, now) => {
    const thread = /^api\/v4\/projects\/(\d+)\/merge_requests\/(\d+)\/notes$/.exec(request.path);
    if (thread) {
      const mr = [...mrs.values()].find(item => item.project_id === Number(thread[1]) && item.iid === Number(thread[2]))!;
      const list = [...notes.get(mr.id) ?? []].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
      const page = Number(param(request, 'page')), size = Number(param(request, 'per_page'));
      return ok(now, clone(list.slice((page - 1) * size, page * size)));
    }
    const project = /^api\/v4\/projects\/payments%2F(billing|ledger)$/.exec(request.path)?.[1];
    if (project) return ok(now, { id: project === 'billing' ? 42 : 43 });
    const pipelineProject = /^api\/v4\/projects\/(\d+)\/pipelines$/.exec(request.path)?.[1];
    if (pipelineProject) {
      const after = Date.parse(param(request, 'updated_after')!);
      const list = [...pipelines.values()].filter(item => item.project_id === Number(pipelineProject) && Date.parse(item.updated_at) >= after)
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id - b.id);
      return ok(now, clone(list.slice(0, Number(param(request, 'per_page')))));
    }
    const after = Date.parse(param(request, 'updated_after')!);
    const list = [...mrs.values()].filter(mr => Date.parse(mr.updated_at) >= after)
      .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id - b.id);
    return ok(now, clone(list.slice(0, Number(param(request, 'per_page')))));
  });
  function act(iid: number, kind: 'comment' | 'approve' | 'merge' | 'pipeline', path = 'payments/billing', at = fake.now) {
    if (kind === 'pipeline') {
      // A pipeline finishes without touching its merge request.
      const time = new Date(at).toISOString();
      const id = ++pipelineId;
      pipelines.set(id, { ...clone(gitlabPipelines[0]!), id, project_id: path === 'payments/billing' ? 42 : 43,
        ref: 'refs/merge-requests/' + iid + '/head', status: id % 2 ? 'success' : 'failed', created_at: time, updated_at: time });
      return 'mr-' + iid + '#' + id;
    }
    const id = 5000 + iid + (path === 'payments/billing' ? 0 : 1000);
    const mr = mrs.get(id) ?? { ...clone(gitlabMrs[0]!), id, iid, project_id: path === 'payments/billing' ? 42 : 43,
      state: 'opened', merged_at: null as unknown as string, merged_by: null as unknown as (typeof gitlabMrs)[number]['merged_by'],
      references: { short: '!' + iid, relative: '!' + iid, full: path + '!' + iid } };
    const time = new Date(at).toISOString();
    mr.updated_at = time;
    mrs.set(id, mr);
    if (kind === 'merge') {
      Object.assign(mr, { state: 'merged', merged_at: time, merged_by: clone(gitlabMrs[0]!.merged_by) });
      return 'mr-' + iid + '#' + id;
    }
    const note = { ...clone(gitlabNotes[kind === 'approve' ? 0 : 1]!), id: ++noteId, created_at: time, updated_at: time, noteable_id: id, noteable_iid: iid };
    notes.set(id, [...notes.get(id) ?? [], note]);
    return 'mr-' + iid + '#' + note.id;
  }
  return Object.assign(fake, { act });
}

function sentryServer() {
  const issues: Array<(typeof sentryIssues)[number]> = [];
  let id = 4300;
  const fake = server((request, now) => {
    if (request.path.endsWith('/projects/')) return ok(now, clone(sentryProjects));
    const projects = new Set(request.query.filter(([key]) => key === 'project').map(([, value]) => value));
    const [, from, to] = /firstSeen:>=(\S+) firstSeen:<(\S+)/.exec(param(request, 'query')!)!;
    const list = issues.filter(issue => projects.has(issue.project.id) &&
      Date.parse(issue.firstSeen) >= Date.parse(from + 'Z') && Date.parse(issue.firstSeen) < Date.parse(to + 'Z'))
      .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen) || Number(b.id) - Number(a.id));
    const offset = Number(param(request, 'cursor')?.split(':')[1] ?? 0), size = Number(param(request, 'limit'));
    const more = offset + size < list.length;
    return ok(now, clone(list.slice(offset, offset + size)), {
      link: `<https://sentry.example.invalid/api/0/>; rel="next"; results="${more}"; cursor="0:${offset + size}:0"` });
  });
  function act(project = 'billing-api', at = fake.now) {
    const match = sentryProjects.find(item => item.slug === project)!;
    const time = new Date(at).toISOString();
    issues.push({ ...clone(sentryIssues[0]!), id: String(++id), shortId: project.toUpperCase() + '-' + id.toString(36).toUpperCase(),
      firstSeen: time, lastSeen: time, project: { id: match.id, slug: project, name: project } });
    return String(id);
  }
  return Object.assign(fake, { act });
}

/** The poller of the app with a cursor store like runtime.db and a dedupe like routing.accept. */
function harness(source: SourceKind, reader: () => CompanyReader) {
  let cursor: string | null = null;
  const store = { read: () => cursor, save(previous: string | null, next: string) {
    if (previous !== cursor) throw new Error('Cursor changed');
    cursor = next;
  } };
  const accepted = new Map<string, RoutedEvent>();
  const fresh: string[] = [];
  let published = 0;
  const publish = (event: RoutedEvent) => {
    published++;
    const identity = JSON.stringify([event.source, event.project, event.eventType, event.externalId, event.fingerprint,
      event.state, event.level, event.time, event.key]);
    if (!accepted.has(identity)) {
      accepted.set(identity, event);
      fresh.push(event.source === 'sentry' ? event.externalId! : event.externalId + '#' + event.change!.revision);
    }
    return 'receipt-' + accepted.size;
  };
  const errors: unknown[] = [];
  const open = () => sourcePoller({ source, minutes: 1, cursor: store, read: (_source, after) => reader()(after), publish,
    onError: error => errors.push(error) });
  let poller = open();
  let current: CompanyReader | undefined;
  const cached = reader;
  reader = () => current ??= cached();
  return {
    errors, fresh, get cursor() { return cursor; }, get published() { return published; },
    poll: () => poller.poll(),
    /** Like quitting and starting the app: a new poller and reader over the same stored cursor. */
    async restart() { await poller.close(); current = undefined; poller = open(); },
    sleep: () => poller.suspend(),
    wake: () => poller.resume(),
    close: () => poller.close(),
  };
}
const unique = (items: string[]) => [...new Set(items)].sort();

it('reads a recorded Jira search into status, assignee, field and comment changes without secrets or links', async () => {
  const fake = server((_, now) => ok(now, clone(jiraSearch)));
  fake.now = start + 5 * 60_000;
  const read = jiraReader({ projects: ['PAY'] }, { transport: fake.transport, limits, now: () => fake.now });
  const page = await read('at:' + start);
  expect(page.more).toBe(false);
  expect(page.next).toBe('at:' + (fake.now - 30_000));
  expect(page.changes.map(item => [item.revision, item.actor, item.payload])).toEqual([
    [30001, 'petrova', { kind: 'issue.status', status: 'In-Progress' }],
    [30001, 'petrova', { kind: 'issue.assignee', assignee: 'ivanov' }],
    [30002, 'petrova', { kind: 'issue.status', status: 'Na-proverke' }],
    [30003, 'petrova', { kind: 'issue.field', field: 'priority', value: 'High' }],
    [20001, 'ivanov', { kind: 'issue.comment', id: 'comment-20001', text: 'Посмотрите лог: [ссылка]' }],
  ]);
  expect(page.changes.every(item => item.project === 'pay' && item.object === 'PAY-241' && !item.baseline)).toBe(true);
  expect(JSON.stringify(page)).not.toMatch(/Synthetic|kibana/);
  const jql = param(fake.requests[0]!, 'jql');
  expect(jql).toBe('project in ("PAY") AND updated >= "-10m" ORDER BY updated ASC, key ASC');
});

it('reads recorded GitLab merge requests and notes into comments, approvals and merges', async () => {
  const fake = server((request, now) => ok(now, clone(request.path.endsWith('/notes') ? gitlabNotes :
    request.path === 'api/v4/projects/payments%2Fbilling' ? { id: 42 } : request.path.endsWith('/pipelines') ? gitlabPipelines : gitlabMrs)));
  fake.now = start + 5 * 60_000;
  const read = gitlabReader({ projects: ['payments/billing'] }, { transport: fake.transport, limits, now: () => fake.now });
  const page = await read('at:' + start);
  expect(page.changes.map(item => [item.project, item.object, item.revision, item.payload.kind, item.actor])).toEqual([
    ['payments-billing', 'mr-17', 9002, 'mr.comment', 'ivanov'],
    ['payments-billing', 'mr-17', 9003, 'mr.review', 'petrova'],
    ['payments-billing', 'mr-17', Date.parse(gitlabMrs[0]!.merged_at), 'mr.review', 'petrova'],
    ['payments-billing', 'mr-18', 77012, 'pipeline.status', 'gitlab'],
  ]);
  expect(page.changes.map(item => 'status' in item.payload ? item.payload.status : item.payload.kind))
    .toEqual(['mr.comment', 'approved', 'merged', 'failed']);
  expect(fake.requests.at(-1)).toEqual({ path: 'api/v4/projects/42/pipelines', query: [['updated_after', new Date(start).toISOString()],
    ['order_by', 'updated_at'], ['sort', 'asc'], ['per_page', '10']] });
  expect(fake.requests[0]).toEqual({ path: 'api/v4/merge_requests', query: [['scope', 'all'], ['state', 'all'],
    ['updated_after', new Date(start).toISOString()], ['order_by', 'updated_at'], ['sort', 'asc'], ['per_page', '10']] });
  expect(fake.requests[1]!.path).toBe('api/v4/projects/42/merge_requests/17/notes');
});

it('reads recorded Sentry issues of watched projects only and fits real short ids', async () => {
  const fake = server((request, now) => ok(now, clone(request.path.endsWith('/projects/') ? sentryProjects : sentryIssues)));
  fake.now = start + 5 * 60_000;
  const read = sentryReader({ organization: 'acme', projects: ['billing', 'billing-api'], origin: 'https://tools.example.org/sentry/' },
    { transport: fake.transport, limits, now: () => fake.now });
  const page = await read('at:' + start);
  expect(page.links).toEqual({ 4241: 'https://tools.example.org/sentry/organizations/acme/issues/4241/' });
  expect(normalizeIssue(page.issues[0]!, page.links?.['4241']).issue?.link).toBe('https://tools.example.org/sentry/organizations/acme/issues/4241/');
  // The answer's own permalink is ignored, and a webhook cannot set a link at all.
  expect(normalizeIssue({ ...page.issues[0]!, permalink: 'https://evil.example.org/issues/4241/' } as never).issue?.link).toBe('https://sentry.invalid/issues/4241/');
  expect(page.issues).toEqual([expect.objectContaining({ id: '4241', shortId: 'BILLINGAPI-3F', project: { slug: 'billing-api' },
    status: 'unresolved', level: 'error', firstSeen: '2026-12-20T07:00:05.120Z' })]);
  expect(fake.requests[1]!.query.filter(([key]) => key === 'project')).toEqual([['project', '11'], ['project', '12']]);
  const leaky = [{ ...clone(sentryIssues[0]!), title: 'Auth failed for glpat-AAAAAAAAAAAAAAAAAAAA' }];
  const secret = server((request, now) => ok(now, clone(request.path.endsWith('/projects/') ? sentryProjects : leaky)));
  secret.now = fake.now;
  const redacted = await sentryReader({ organization: 'acme', projects: ['billing-api'] }, { transport: secret.transport, limits, now: () => secret.now })('at:' + start);
  expect(redacted.issues.map(issue => issue.title)).toEqual(['Ошибка BILLINGAPI-3F']);
  const blind = sentryReader({ organization: 'acme', projects: ['billing', 'payroll'] }, { transport: fake.transport, limits, now: () => fake.now });
  await expect(blind('at:' + start)).rejects.toMatchObject({ kind: 'permissions' });
});

const scenarios = {
  jira: () => {
    const fake = jiraServer();
    return { fake, read: () => jiraReader({ projects: ['PAY', 'OPS'] }, { transport: fake.transport, limits, now: () => fake.now }),
      act: (n: number) => fake.act((n % 3 ? 'PAY-' : 'OPS-') + (1 + n % 40), n % 2 ? 'status' : 'comment') };
  },
  gitlab: () => {
    const fake = gitlabServer();
    return { fake, read: () => gitlabReader({ projects: ['payments/billing', 'payments/ledger'] }, { transport: fake.transport, limits, now: () => fake.now }),
      act: (n: number) => fake.act(1 + n % 35, n % 7 === 3 ? 'pipeline' : n % 5 ? 'comment' : 'approve', n % 4 ? 'payments/billing' : 'payments/ledger') };
  },
  sentry: () => {
    const fake = sentryServer();
    return { fake, read: () => sentryReader({ organization: 'acme', projects: ['billing', 'billing-api'] }, { transport: fake.transport, limits, now: () => fake.now }),
      act: (n: number) => fake.act(n % 2 ? 'billing' : 'billing-api') };
  },
};

for (const source of ['jira', 'gitlab', 'sentry'] as const) {
  it(`${source}: after sleep, a restart and API errors every change arrives exactly once`, async () => {
    const { fake, read, act } = scenarios[source]();
    const app = harness(source, read);
    const expected: string[] = [];
    // Changes made before the connection existed are not replayed.
    act(1000);
    fake.now += 60_000;
    await app.poll();
    expect(app.cursor).toBe('at:' + (Math.floor(fake.now / 1000) * 1000 - 30_000));
    expect(app.fresh).toEqual([]);

    // An ordinary minute.
    for (let n = 0; n < 4; n++) { fake.now += 1_000; expected.push(act(n)); }
    fake.now += 60_000;
    await app.poll();
    expect(unique(app.fresh)).toEqual(unique(expected));

    // The laptop sleeps for two hours: 150 changes pile up, more than one page and one poll page.
    app.sleep();
    for (let n = 4; n < 154; n++) { fake.now += 40_000; expected.push(act(n)); }
    fake.now += 60_000;
    // The first reads after waking fail: the network is not up yet, then the server is overloaded.
    fake.failures.push(new Error('ENETUNREACH'));
    await app.wake();
    expect(app.errors).toHaveLength(1);
    fake.failures.push({ status: 502, headers: {}, body: 'Bad gateway' });
    await expect(app.poll()).rejects.toMatchObject({ kind: 'unavailable' });
    // The server fails in the middle of the catch-up: the pages already saved stay delivered.
    const saved = app.cursor;
    fake.trap = { when: () => app.cursor !== saved, failure: { status: 500, headers: {}, body: '' } };
    await expect(app.poll()).rejects.toMatchObject({ kind: 'unavailable' });
    expect(app.fresh.length).toBeGreaterThan(4);
    expect(app.fresh.length).toBeLessThan(expected.length);

    // A restart in the middle of what is left.
    for (let n = 154; n < 160; n++) { fake.now += 1_000; expected.push(act(n)); }
    fake.failures.push({ status: 429, headers: { 'retry-after': '120' }, body: '' });
    await expect(app.poll()).rejects.toBeInstanceOf(RetryLater);
    await app.restart();
    fake.now += 60_000;
    await app.poll();

    // A change still inside the settle window waits for the next poll.
    fake.now += 60_000;
    const late = act(160);
    fake.now += 5_000;
    await app.poll();
    expect(app.fresh).not.toContain(late);
    fake.now += 60_000;
    await app.poll();
    expected.push(late);
    await app.poll();

    expect(app.fresh).toHaveLength(expected.length);
    expect(unique(app.fresh)).toEqual(unique(expected));
    await app.close();
  });
}

it('a Jira list that shifts between pages loses no issue', async () => {
  const { fake, read } = scenarios.jira();
  const app = harness('jira', read);
  await app.poll();
  const expected = Array.from({ length: 25 }, (_, n) => { fake.now += 1_000; return fake.act('PAY-' + (n + 1), 'status'); });
  fake.now += 60_000;
  // While the reader is on the second page, the first issue changes and moves to the end of the list.
  fake.trap = { when: request => param(request, 'startAt') === '9', effect: () => expected.push(fake.act('PAY-1', 'comment')) };
  await app.poll();
  fake.now += 60_000;
  await app.poll();
  expect(app.fresh).toHaveLength(26);
  expect(unique(app.fresh)).toEqual(unique(expected));
  await app.close();
});

it('maps HTTP answers to what settings can show and honours Retry-After', async () => {
  const answer = (status: number, headers: Record<string, string> = {}) => call(async () => ({ status, headers, body: '' }), { path: 'x', query: [] }, start);
  await expect(answer(401)).rejects.toMatchObject({ kind: 'credentials' });
  await expect(answer(403)).rejects.toMatchObject({ kind: 'permissions' });
  await expect(answer(404)).rejects.toMatchObject({ kind: 'address' });
  await expect(answer(503)).rejects.toMatchObject({ kind: 'unavailable' });
  await expect(answer(400)).rejects.toBeInstanceOf(ApiFailure);
  await expect(answer(429, { 'retry-after': '90' })).rejects.toMatchObject({ seconds: 90 });
  await expect(answer(503, { 'retry-after': new Date(start + 30_000).toUTCString() })).rejects.toMatchObject({ seconds: 30 });
  await expect(answer(429, { 'retry-after': '86400' })).rejects.toMatchObject({ seconds: 3600 });
});

it('carries comment text only when it is safe to show', () => {
  expect(commentText('  Готово\nсм. https://gitlab.example.invalid/x  ')).toBe('Готово\nсм. [ссылка]');
  expect(commentText('token glpat-AAAAAAAAAAAAAAAAAAAA')).toMatch(/не показан/);
  expect(commentText('{{ $json.secret }}')).not.toContain('{{');
  expect(commentText('a'.repeat(400))).toHaveLength(300);
  expect(commentText(null)).toMatch(/не показан/);
});

it('gitlab: a busy pipeline list that stops early holds the cursor for the merge requests too', async () => {
  const { fake, read } = scenarios.gitlab();
  const app = harness('gitlab', read);
  await app.poll();
  const expected: string[] = [];
  // Seventy pipelines finish while comments arrive in between: more than one request can carry.
  for (let n = 0; n < 70; n++) {
    fake.now += 5_000;
    expected.push(fake.act(1 + n % 9, n % 5 ? 'pipeline' : 'comment'));
  }
  fake.now += 60_000;
  await app.poll();
  expect(app.fresh).toHaveLength(expected.length);
  expect(unique(app.fresh)).toEqual(unique(expected));
  const pipelineRequests = fake.requests.filter(request => request.path.endsWith('/pipelines')).length;
  expect(pipelineRequests).toBeGreaterThan(3);
  await app.close();
});
