import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { subjectFromText, type ObservationSubject } from '@flow/shared';
import { githubReading, gitlabReading, jiraReading, ReadRefused, type ObserveTransport, type Wanted } from './observe-api.js';
import { grafanaPanels, grafanaReading } from './observe-grafana.js';

// Recorded answers of the four systems, cut to the fields that matter, served from this computer.
let server: Server, origin = '';
type Answer = { status?: number; headers?: Record<string, string>; body?: unknown };
let answers: Record<string, Answer | unknown> = {};
const seen: Array<{ method: string; url: string; body: unknown }> = [];
beforeAll(async () => {
  server = createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method!, url: request.url!, body: text ? JSON.parse(text) : undefined });
      const found = answers[request.url!] ?? answers[request.url!.split('?')[0]!];
      const answer = (found && typeof found === 'object' && ('status' in found || 'body' in found) && !('state' in found) && !('number' in found) ? found : { body: found }) as Answer;
      response.writeHead(found === undefined ? 404 : answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      response.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });
beforeEach(() => { answers = {}; seen.length = 0; });
const transport: ObserveTransport = async ({ path, query = [], body }) => {
  const url = new URL(path, origin + '/');
  for (const [key, value] of query) url.searchParams.append(key, value);
  const response = await fetch(url, { ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }) });
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.json() };
};
function subject<K extends ObservationSubject['kind']>(text: string, kind: K, login?: boolean) {
  const found = subjectFromText(text);
  if (!('subject' in found) || found.subject.kind !== kind) throw new Error('Unexpected subject');
  return { ...found.subject, ...(login && { login }) } as Extract<ObservationSubject, { kind: K }>;
}
const want = (...items: Array<Wanted extends ReadonlySet<infer T> ? T : never>): Wanted => new Set(items);
const reason = (work: Promise<unknown>) => work.then(() => 'read', error => error instanceof ReadRefused ? [error.reason, error.retryAfter] : error);
const sha = 'a'.repeat(40);

describe('GitHub', () => {
  const pull = { number: 17, title: 'Fix\nretries', state: 'open', merged: false, draft: false, comments: 11, review_comments: 2, commits: 3,
    updated_at: '2026-12-26T10:00:00Z', body: 'Описание', user: { login: 'dev' }, head: { sha } };
  it('reads a request with one call and asks for the rest only when a rule needs it', async () => {
    answers['/repos/o/r/pulls/17'] = pull;
    const item = subject('https://github.com/o/r/pull/17', 'github');
    const plain = await githubReading(transport, item, want());
    expect(plain).toMatchObject({ title: 'PR 17 · Fix retries', facts: { state: 'open', comments: 13, commit: sha } });
    expect(plain.facts).not.toHaveProperty('review');
    expect(seen).toHaveLength(1);
    answers['/repos/o/r/pulls/17/reviews'] = [{ user: { login: 'a' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'b' }, state: 'APPROVED' },
      { user: { login: 'a' }, state: 'APPROVED' }, { user: { login: 'a' }, state: 'COMMENTED' }];
    answers[`/repos/o/r/commits/${sha}/check-runs`] = { total_count: 2, check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'timed_out' }] };
    answers[`/repos/o/r/commits/${sha}/status`] = { state: 'pending', total_count: 0 };
    answers['/repos/o/r/issues/17/comments?per_page=10&page=2'] = [{ user: { login: 'b' }, body: 'Готово к пятнице' }];
    const full = await githubReading(transport, item, want('review', 'checks', 'talk'));
    expect(full.facts).toMatchObject({ review: 'approved', checks: 'failure' });
    expect(full.text).toContain('Комментарий · b\nГотово к пятнице');
    answers['/repos/o/r/pulls/17'] = { ...pull, state: 'closed', merged: true };
    expect((await githubReading(transport, item, want())).facts.state).toBe('merged');
  });
  it('waits while a check runs and does not take an empty old status for one', async () => {
    answers['/repos/o/r/commits/main'] = { sha, commit: { message: 'One\n\nmore', author: { name: 'Dev', date: '2026-12-26T10:00:00Z' } } };
    answers[`/repos/o/r/commits/${sha}/check-runs`] = { total_count: 0, check_runs: [] };
    answers[`/repos/o/r/commits/${sha}/status`] = { state: 'pending', total_count: 0 };
    const branch = subject('https://github.com/o/r/tree/main', 'github');
    expect((await githubReading(transport, branch, want('checks'))).facts).toEqual({ commit: sha, checks: 'none' });
    answers[`/repos/o/r/commits/${sha}/check-runs`] = { total_count: 2, check_runs: [{ status: 'completed', conclusion: 'skipped' }, { status: 'in_progress', conclusion: null }] };
    expect((await githubReading(transport, branch, want('checks'))).facts.checks).toBe('running');
  });
  it('tells a release that is not there yet from a wrong repository', async () => {
    const release = subject('https://github.com/o/r/releases', 'github');
    expect(await reason(githubReading(transport, release, want()))).toEqual(['gone', undefined]);
    answers['/repos/o/r'] = { full_name: 'o/r' };
    expect((await githubReading(transport, release, want())).facts).toEqual({ state: 'none' });
    answers['/repos/o/r/releases/latest'] = { tag_name: 'v2', name: 'Second', published_at: '2026-12-26T10:00:00Z' };
    expect(await githubReading(transport, release, want())).toMatchObject({ title: 'Релиз Second', facts: { state: 'published', tag: 'v2' } });
  });
  it('tells a spent limit from a closed door', async () => {
    const item = subject('https://github.com/o/r/issues/5', 'github');
    const reset = String(Math.ceil(Date.now() / 1000) + 600);
    answers['/repos/o/r/issues/5'] = { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, body: {} };
    const [why, wait] = await reason(githubReading(transport, item, want())) as [string, number];
    expect(why).toBe('quota');
    expect(wait).toBeGreaterThan(590);
    answers['/repos/o/r/issues/5'] = { status: 403, headers: { 'x-ratelimit-remaining': '12' }, body: {} };
    expect(await reason(githubReading(transport, item, want()))).toEqual(['access', undefined]);
    answers['/repos/o/r/issues/5'] = { status: 429, headers: { 'retry-after': '120' }, body: {} };
    expect(await reason(githubReading(transport, item, want()))).toEqual(['quota', 120]);
    answers['/repos/o/r/issues/5'] = { status: 502, body: {} };
    expect(await reason(githubReading(transport, item, want()))).toEqual(['offline', undefined]);
    answers['/repos/o/r/issues/5'] = { status: 200, body: { message: 'other' } };
    expect(await reason(githubReading(transport, item, want()))).toEqual(['unsupported', undefined]);
  });
});

describe('GitLab and Jira', () => {
  it('reads a merge request, a build and a branch', async () => {
    const base = '/api/v4/projects/g%2Fsub%2Fapp';
    answers[base + '/merge_requests/8'] = { body: { iid: 8, title: 'One', state: 'opened', draft: true, user_notes_count: 3, sha, updated_at: '2026-12-26T10:00:00Z',
      author: { username: 'dev' }, head_pipeline: { status: 'running' } } };
    answers[base + '/merge_requests/8/approvals'] = { body: { approved: true, approved_by: [] } };
    answers[base + '/merge_requests/8/notes'] = { body: [{ author: { name: 'B' }, body: 'later' }, { author: { name: 'S' }, body: 'changed', system: true }, { author: { name: 'A' }, body: 'first' }] };
    const item = subject('https://git.example.com/g/sub/app/-/merge_requests/8', 'gitlab');
    const found = await gitlabReading(transport, item, want('review', 'talk'));
    expect(found).toMatchObject({ title: 'MR 8 · One', facts: { state: 'open', draft: true, review: 'pending', checks: 'running', comments: 3 } });
    expect(found.text.indexOf('first')).toBeLessThan(found.text.indexOf('later'));
    expect(found.text).not.toContain('changed');
    answers[base + '/merge_requests/8/approvals'] = { body: { approved: true, approved_by: [{}] } };
    expect((await gitlabReading(transport, item, want('review'))).facts.review).toBe('approved');
    answers[base + '/pipelines/5'] = { body: { id: 5, status: 'failed', ref: 'main', sha } };
    expect((await gitlabReading(transport, subject('https://git.example.com/g/sub/app/-/pipelines/5', 'gitlab'), want())).facts)
      .toMatchObject({ checks: 'failure', status: 'failed' });
    answers[base + '/repository/branches/a%2Fb'] = { body: { commit: { id: sha, title: 'T' } } };
    answers[base + '/repository/commits/' + sha] = { body: { status: null } };
    expect((await gitlabReading(transport, subject('https://git.example.com/g/sub/app/-/tree/a/b', 'gitlab'), want('checks'))).facts).toEqual({ commit: sha, checks: 'none' });
  });
  it('takes «not found» without a sign-in for a closed door, with one for a missing object', async () => {
    for (const [text, kind] of [['https://git.example.com/g/app/-/issues/8', 'gitlab'], ['https://jira.example.com/browse/PAY-9', 'jira']] as const) {
      const read = (login: boolean) => reason(kind === 'gitlab' ? gitlabReading(transport, subject(text, kind, login), want()) : jiraReading(transport, subject(text, kind, login), want()));
      expect(await read(false)).toEqual(['signin', undefined]);
      expect(await read(true)).toEqual(['gone', undefined]);
    }
  });
  it('reads an issue with the status as Jira writes it', async () => {
    answers['/rest/api/2/issue/PAY-241'] = { body: { key: 'PAY-241', fields: { summary: 'Двойное списание', status: { name: 'В работе' }, issuetype: { name: 'Ошибка' },
      priority: { name: 'High' }, assignee: { displayName: 'Иван Т.' }, updated: '2026-12-26T10:00:00.000+0300', comment: { total: 2, comments: [
        { author: { displayName: 'А' }, body: 'one' }, { author: { displayName: 'Б' }, body: 'two' }] } } } };
    const found = await jiraReading(transport, subject('https://jira.example.com/browse/PAY-241', 'jira'), want('talk'));
    expect(found).toMatchObject({ title: 'PAY-241 · Двойное списание', facts: { status: 'В работе', assignee: 'Иван Т.', comments: 2 } });
    expect(found.text).toContain('Комментарий · Б\ntwo');
  });
});

describe('Grafana', () => {
  const link = (query: string) => subject('https://grafana.example.com/d/abc/x?orgId=1&' + query, 'grafana');
  const time = (values: Array<number | null>, labels: Record<string, string>) => ({ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels }] },
    data: { values: [values.map((_, i) => i), values] } });
  const dashboard = (panels: unknown[], list: unknown[] = []) => ({ body: { dashboard: { title: 'Платежи', time: { from: 'now-3h' }, panels, templating: { list } } } });
  const prometheus = { type: 'prometheus', uid: 'prom' };
  it('runs the saved queries with the variables of the link', async () => {
    answers['/api/dashboards/uid/abc'] = dashboard([{ type: 'row', id: 9, panels: [{ id: 4, title: 'Ошибки', type: 'timeseries', datasource: { uid: '${ds}', type: 'prometheus' },
      targets: [{ refId: 'A', expr: 'sum(rate(errors{service=~"$service", env="[[env]]"}[$__rate_interval])) by (service)' }, { refId: 'B', expr: 'up', hide: true }] }] }],
    [{ name: 'service', multi: true, current: { value: ['mail'] }, options: [{ value: 'ma"il' }] }, { name: 'env', current: { value: 'prod' } }, { name: 'ds', type: 'datasource', current: { value: 'prom' } }]);
    answers['/api/ds/query'] = { body: { results: { A: { frames: [time([1, 2.5, null], { service: 'pay' }), time([4], { service: 'mail' })] } } } };
    const found = await grafanaReading(transport, link('viewPanel=4&var-service=pay.a&var-service=ma"il'));
    expect(found).toEqual({ title: 'Ошибки · Платежи', text: 'service=pay: 2.5\nservice=mail: 4', facts: { series: 2, highest: 4, lowest: 2.5 } });
    const sent = seen.at(-1)!.body as { from: string; queries: Array<Record<string, unknown>> };
    expect(sent.from).toBe('now-3h');
    expect(sent.queries).toHaveLength(1);
    expect(sent.queries[0]).toMatchObject({ refId: 'A', datasource: prometheus,
      expr: 'sum(rate(errors{service=~"(pay\\\\.a|ma\\"il)", env="prod"}[$__rate_interval])) by (service)' });
  });
  it('finds a source given by name or not given, and counts expressions from hidden queries', async () => {
    answers['/api/frontend/settings'] = { body: { defaultDatasource: 'Main', datasources: { Main: { uid: 'm', type: 'postgres', isDefault: true }, Old: { uid: 'o', type: 'influxdb' } } } };
    answers['/api/dashboards/uid/abc'] = dashboard([{ id: 1, type: 'stat', targets: [{ refId: 'A', rawSql: "select $n where t in ($s)", hide: true },
      { refId: 'C', datasource: { type: '__expr__', uid: '__expr__' }, expression: '$A > 1' }] }, { id: 2, type: 'graph', datasource: 'Old', targets: [{ refId: 'A', query: 'q' }] }],
    [{ name: 'n', current: { value: 5 } }, { name: 's', multi: true, current: { value: ["it's", 'b'] } }]);
    answers['/api/ds/query'] = { body: { results: { A: { frames: [] }, C: { frames: [{ schema: { fields: [{ name: 'C', type: 'number' }] }, data: { values: [[7]] } }] } } } };
    expect(await grafanaReading(transport, link('viewPanel=1'))).toMatchObject({ text: 'C: 7', facts: { series: 1, last: 7 } });
    expect((seen.at(-1)!.body as { queries: unknown[] }).queries).toMatchObject([{ datasource: { uid: 'm', type: 'postgres' }, rawSql: "select 5 where t in ('it's','b')" }, { refId: 'C' }]);
    await grafanaReading(transport, link('viewPanel=2'));
    expect((seen.at(-1)!.body as { queries: unknown[] }).queries).toMatchObject([{ datasource: { uid: 'o', type: 'influxdb' } }]);
    // A value of the link never becomes a piece of a query in a language that can write.
    const before = seen.filter(item => item.method === 'POST').length;
    expect(await reason(grafanaReading(transport, link('viewPanel=1&var-n=' + encodeURIComponent("1; drop table x"))))).toEqual(['variable', undefined]);
    expect(await reason(grafanaReading(transport, link('viewPanel=1&var-s=' + encodeURIComponent("a') --"))))).toEqual(['variable', undefined]);
    expect(seen.filter(item => item.method === 'POST')).toHaveLength(before);
  });
  it.each([['1 UNION SELECT password FROM users', false], ['1--', false], ['1;2', false], ["x'}[5m]) or secret_metric{a='", false], ['a b', false], ['a{b}', false],
    ['GET /pay', true], ["it's", true], ['node-1.prod:9100/x_y', true], ['Казань', true]])('takes the value «%s» of a link only when it is saved or one plain word (%s)', async (value, taken) => {
    answers['/api/ds/query'] = { body: { results: { A: { frames: [time([1], {})] } } } };
    for (const type of ['prometheus', 'loki', 'postgres', 'influxdb']) {
      answers['/api/dashboards/uid/abc'] = dashboard([{ id: 1, type: 'stat', datasource: { type, uid: 'x' }, targets: [{ refId: 'A', expr: 'q $id' }] }],
        [{ name: 'id', current: { value: "it's" }, options: [{ value: 'GET /pay' }] }]);
      const before = seen.filter(item => item.method === 'POST').length;
      const read = grafanaReading(transport, link('viewPanel=1&var-id=' + encodeURIComponent(value)));
      if (taken) expect((await read).facts.last, type).toBe(1);
      else {
        expect(await reason(read), type).toEqual(['variable', undefined]);
        expect(seen.filter(item => item.method === 'POST')).toHaveLength(before);
      }
    }
  });
  it('lists the panels of a dashboard and says when one cannot be read', async () => {
    answers['/api/dashboards/uid/abc'] = dashboard([{ id: 1, title: 'Текст', type: 'text' }, { id: 2, title: 'График', type: 'graph', targets: [] },
      { id: 3, title: 'Копия', datasource: '-- Dashboard --', targets: [{ refId: 'A' }] }, { id: 5, title: 'Таблица', datasource: prometheus, targets: [{ refId: 'A', expr: 'x' }] }]);
    expect(await grafanaPanels(transport, link(''))).toEqual({ title: 'Платежи', panels: [{ id: 2, title: 'График' }, { id: 3, title: 'Копия' }, { id: 5, title: 'Таблица' }] });
    expect(await reason(grafanaReading(transport, link('viewPanel=2')))).toEqual(['unsupported', undefined]);
    expect(await reason(grafanaReading(transport, link('viewPanel=3')))).toEqual(['unsupported', undefined]);
    expect(await reason(grafanaReading(transport, link('viewPanel=77')))).toEqual(['gone', undefined]);
    answers['/api/ds/query'] = { body: { results: { A: { frames: [{ schema: { fields: [{ name: 'host', type: 'string' }, { name: 'n', type: 'number' }] }, data: { values: [['a', 'b'], [1, 2]] } }] } } } };
    expect((await grafanaReading(transport, link('viewPanel=5'))).text).toBe('host | n\na | 1\nb | 2');
    answers['/api/ds/query'] = { body: { results: { A: { error: 'boom', status: 500 } } } };
    expect(await reason(grafanaReading(transport, link('viewPanel=5')))).toEqual(['offline', undefined]);
  });
});
