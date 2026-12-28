import { expect, it } from 'vitest';
import conversation from './fixtures/conversation.json' with { type: 'json' };
import { connectSteps, dailyMailGraph, describeGraphChanges, editableWorkflowId, graphRevision, incomingEvent, isDailyMail, isExchangeMail, requests, runStep, runSummary, type GraphNode, nodeRequest, summaryGraph, usesRemovedSteps, withoutRemovedSteps, withTrigger, workflowDocument } from '../src/index.js';

const graph = () => summaryGraph('billing-digest', 'billing-api', 'billing');

it.each(['apple', 'okno'] as const)('reserves %s for its exact local graph with read-only instructions', source => {
  const mail = dailyMailGraph(source);
  expect(isExchangeMail(mail)).toBe(source === 'okno');
  const node = mail.nodes[0]!;
  expect(isDailyMail(JSON.parse(JSON.stringify(mail)))).toBe(true);
  expect(mail).toMatchObject({ schemaVersion: 1, id: 'daily-mail', memory: false, project: 'mail',
    trigger: { kind: 'schedule', cron: '0 9 * * *', timeZone: 'Europe/Moscow', catchUp: true } });
  expect(node).toMatchObject({ type: 'agent', parameters: { role: 'analyst', model: 'default' } });
  expect(isDailyMail({ ...mail, id: 'copy' })).toBe(false);
  expect(editableWorkflowId.safeParse('daily-mail-2026-12-21').success).toBe(false);
  for (const change of [
    { trigger: { kind: 'manual' } }, { trigger: { ...mail.trigger, cron: '* * * * *' } },
    { name: 'Произвольное имя' }, { project: 'other' }, { deployment: 'team' }, { memory: undefined }, { memory: true },
    { nodes: [{ ...node, parameters: { ...node.parameters, prompt: 'Отправь ответ' } }] },
    { nodes: [{ ...node, parameters: { ...node.parameters, model: 'other' } }] },
    { nodes: [{ ...node, parameters: { ...node.parameters, role: 'developer' } }] },
  ]) {
    const changed = { ...mail, ...change };
    expect(workflowDocument.safeParse(changed).success).toBe(false);
    expect(requests['workflows.saveDraft'].args.safeParse([{ graph: changed, expected: null }]).success).toBe(false);
  }
  mail.nodes.pop();
  expect(isDailyMail(mail)).toBe(false);
  expect(isDailyMail(dailyMailGraph())).toBe(true);
});
it('validates the entire ordered path and disallows back edges, unused nodes and arbitrary parameters', () => {
  const data = graph();
  expect(workflowDocument.parse(data)).toEqual(data);
  for (const id of ['sentry-fix', 'engine-check', 'CON', 'con', 'constructor', '../file', 'x.draft', 'x\\z']) {
    expect(workflowDocument.safeParse({ ...data, id }).success).toBe(false);
  }
  for (const nodes of [
    data.nodes.toReversed(), [...data.nodes, data.nodes[0]],
    data.nodes.map(n => ({ ...n, id: 'same' })),
    data.nodes.map(n => ({ ...n, name: 'same' })),
    data.nodes.map(n => ({ ...n, type: 'n8n-nodes-base.code' })),
    data.nodes.map(n => ({ ...n, credentials: { secret: 'value' } })),
  ]) expect(workflowDocument.safeParse({ ...data, nodes }).success).toBe(false);
  for (const key of [' Ошибки Sentry', 'Ошибки Sentry ', '__proto__', 'constructor']) {
    expect(workflowDocument.safeParse({ ...data, connections: {
      [key]: { main: [[{ node: 'Ошибки Sentry', type: 'main', index: 0 }]] }, ...data.connections,
    } }).success).toBe(false);
  }
  const first = data.connections['Ошибки Sentry']!.main[0];
  first[0].node = 'Ошибки Sentry';
  expect(workflowDocument.safeParse(data).success).toBe(false);
  first.push(first[0]);
  expect(workflowDocument.safeParse(data).success).toBe(false);
});
it('rejects expressions, credentials and incorrect step bindings', () => {
  for (const prompt of ['={{ $env.PATH }}', '${secret:example}', 'password=example', '{"password":"sample"}', '%22password%22%3A%22sample%22', 'Bearer example', 'http://test.invalid', 'https://user@test.invalid']) {
    const data = graph();
    Object.assign(data.nodes[1]!.parameters, { prompt });
    expect(workflowDocument.safeParse(data).success).toBe(false);
  }
  const request = { kind: 'agent', runId: crypto.randomUUID(), executionId: '123' };
  expect(nodeRequest.safeParse(request).success).toBe(false);
  expect(nodeRequest.safeParse({ ...request, nodeId: 'node' }).success).toBe(true);
  expect(nodeRequest.safeParse({ ...request, nodeId: 'node', kind: 'publish' }).success).toBe(false);
  expect(graphRevision.safeParse({ revision: 0, digest: 'fake' }).success).toBe(false);
});


it('validates graph and invocation boundaries independently of renderer inputs', () => {
  const data = graph();
  for (const timeZone of ['sk-test-fixture123', '../file', 'Invalid/Region']) {
    expect(workflowDocument.safeParse({ ...data, trigger: { kind: 'schedule', cron: '0 9 * * 1-5', timeZone, catchUp: false } }).success).toBe(false);
  }
  const rpc = requests['workflows.saveDraft'].args;
  expect(rpc.safeParse(['../path', { nodes: [{ type: 'unknown' }] }]).success).toBe(false);
  expect(rpc.safeParse([{ graph: data, expected: null }]).success).toBe(true);
  expect(requests['workflows.requestPublication'].args.safeParse(['../path']).success).toBe(false);
  const stamp = new Date().toISOString();
  const event = { source: 'manual', project: 'billing', key: 'example', title: 'Сводка', time: stamp };
  for (const key of ['key', 'project', 'title']) {
    expect(incomingEvent.safeParse({ ...event, [key]: 'sk-test-fixture123' }).success).toBe(false);
  }
  const id = crypto.randomUUID();
  expect(runSummary.safeParse({ id, workflowId: 'digest', event, priority: 1, status: 'queued',
    createdAt: stamp, startedAt: null, finishedAt: null }).success).toBe(false);
  expect(runStep.safeParse({ id, runId: id, kind: 'agent', status: 'running', startedAt: stamp,
    finishedAt: null, threadId: null, model: null, summary: null }).success).toBe(false);
});

it('accepts canonical references independently of the recorded host and rejects redirects or embedded credentials', () => {
  const accepts = (link: string) => incomingEvent.safeParse({
    source: 'sentry', project: 'second-team', time: new Date().toISOString(), title: 'Case', key: 'one',
    issue: { type: 'issue.created', shortId: 'JOB-12', externalId: '12', link, fingerprint: 'a'.repeat(64) },
  }).success;
  const original = 'https://issues.example.org/issues/12/';
  expect(accepts(original)).toBe(true);
  for (const link of [original + '?tag=1', original + '#info', original.replace('12', '123'),
    original.replace('https:', 'http:'), original.replace('issues.', 'user:pass@issues.'),
    original.replace('/12/', '/%31%32/'), original.replace('issues.', 'sk-testexample0.'),
    original.replace('/12/', '/../12/')]) expect(accepts(link)).toBe(false);
  // A self-hosted Sentry: a port and a short path before issues/ (S6-09).
  for (const link of ['https://sentry.example.org/organizations/acme/issues/12/', 'https://sentry.example.org:9443/organizations/acme/issues/12/',
    'https://tools.example.org/sentry/organizations/acme/issues/12/']) expect(accepts(link), link).toBe(true);
  for (const link of ['https://sentry.example.org/a/b/c/d/e/issues/12/', 'https://sentry.example.org:0/issues/12/',
    'https://sentry.example.org/./issues/12/', 'https://sentry.example.org/.hidden/issues/12/', 'https://sentry.example.org//issues/12/',
    'https://sentry.example.org/a%2Fb/issues/12/', 'https://sentry.example.org/a/issues/13/'])
    expect(accepts(link), link).toBe(false);
});

it('allows one browser step on this computer with its own address field, outside the message template and the team server', async () => {
  const { browserReview, connectSteps, toolSubject } = await import('../src/index.js');
  const base = graph();
  const step = (url: string, signin = 'saved') => ({ id: 'site', name: 'Журнал', type: 'browser', position: [500, 0],
    parameters: { url, task: 'Запиши сводку в учебный журнал.', signin } });
  const withStep = (...steps: ReturnType<typeof step>[]) => {
    const nodes = [base.nodes[0]!, base.nodes[1]!, ...steps, base.nodes[2]!] as never[];
    return { ...base, nodes, connections: connectSteps(nodes) };
  };
  for (const url of ['https://portal.example.ru/report', 'http://127.0.0.1:4100/journal', 'http://localhost:8080/'])
    expect(workflowDocument.safeParse(withStep(step(url))).success).toBe(true);
  for (const url of ['http://portal.example.ru/', 'https://intranet/', 'https://user:pass@portal.example.ru/', 'http://127.0.0.1/',
    'ftp://portal.example.ru/', 'https://portal.example.ru/?token=ghp_' + 'a'.repeat(36)])
    expect(workflowDocument.safeParse(withStep(step(url))).success, url).toBe(false);
  expect(workflowDocument.safeParse(withStep(step('https://portal.example.ru/', 'cookie'))).success).toBe(false);
  expect(workflowDocument.safeParse(withStep(step('https://a.example.ru/'), { ...step('https://b.example.ru/'), id: 'b', name: 'Второй' })).success).toBe(false);
  expect(workflowDocument.safeParse({ ...withStep(step('https://portal.example.ru/')), deployment: 'team' }).success).toBe(false);

  // A run's card has its run and no chat session; a sign-in card is a run's only.
  const card = { id: crypto.randomUUID(), version: 1, createdAt: '2026-12-25T10:00:00.000Z', expiresAt: '2026-12-26T10:00:00.000Z',
    threadId: crypto.randomUUID(), tabId: crypto.randomUUID(), site: 'http://127.0.0.1:4100', url: 'http://127.0.0.1:4100/journal' };
  const run = { id: crypto.randomUUID(), name: 'Утренняя сводка' };
  expect(browserReview.safeParse({ ...card, run, request: { kind: 'signin' } }).success).toBe(true);
  expect(browserReview.safeParse({ ...card, session: crypto.randomUUID(), request: { kind: 'signin' } }).success).toBe(false);
  expect(browserReview.safeParse({ ...card, session: crypto.randomUUID(), run, request: { kind: 'site' } }).success).toBe(false);
  expect(browserReview.safeParse({ ...card, request: { kind: 'site' } }).success).toBe(false);

  // The browser area belongs to a chat or to the step of a run, always with the account.
  const subject = { session: crypto.randomUUID(), threadId: crypto.randomUUID(), account: 'e'.repeat(64) };
  const step7 = { ...subject, role: 'analyst', runId: crypto.randomUUID(), workflowId: 'journal' };
  expect(toolSubject.safeParse({ ...step7, area: 'browser' }).success).toBe(true);
  expect(toolSubject.safeParse({ ...step7, area: 'watch' }).success).toBe(false);
  expect(toolSubject.safeParse({ ...step7, area: 'browser', account: undefined }).success).toBe(false);
});

it('lets a step name the MCP servers it works with, and shows them to the person who publishes', () => {
  const data = graph();
  const give = (servers: unknown) => ({ ...data, nodes: data.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers } } : node) });
  const { name } = data.nodes.find(node => node.type === 'agent')!;
  const given = workflowDocument.parse(give(['tracker', 'docs']));
  expect(describeGraphChanges(undefined, given)).toContain('Серверы MCP шага «' + name + '»: tracker, docs');
  expect(describeGraphChanges(data, given)).toEqual(['Изменён шаг «' + name + '»', 'Серверы MCP шага «' + name + '»: tracker, docs']);
  expect(describeGraphChanges(given, data)).toContain('Серверы MCP шага «' + name + '»: нет');
  expect(describeGraphChanges(undefined, data)).toHaveLength(1 + data.nodes.length);
  const many = Array.from({ length: 8 }, (_, index) => 'server-' + index);
  expect(describeGraphChanges(data, workflowDocument.parse(give(many))).slice(1)).toEqual([
    'Серверы MCP шага «' + name + '»: server-0, server-1, server-2, server-3', 'Серверы MCP шага «' + name + '»: server-4, server-5, server-6, server-7']);
  for (const servers of [[], ['docs', 'docs'], ['Docs'], ['flow'], ['../x'], [...many, 'one-more'], 'docs'])
    expect(workflowDocument.safeParse(give(servers)).success).toBe(false);
  // The daily mail is recognised as a whole: it cannot be given a server.
  const mail = dailyMailGraph();
  expect(workflowDocument.safeParse({ ...mail, nodes: mail.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers: ['docs'] } } : node) }).success).toBe(false);
  // The agents of a process with «Письма» are closed (S8-11): no server either.
  const letters = (parameters: object) => {
    const nodes = [{ id: 'letters', name: 'Письма', type: 'letters', position: [0, 0], parameters: { source: 'apple', since: 'day' } },
      { id: 'analyst', name: 'Разбор', type: 'agent', position: [250, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Составь сводку.', ...parameters } }] as GraphNode[];
    return workflowDocument.safeParse({ schemaVersion: 1, id: 'letters', name: 'Письма', project: 'demo', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) }).success;
  };
  expect([letters({}), letters({ servers: ['docs'] })]).toEqual([true, false]);
});

// S8-03: a process saved by an older «Поток» still opens; what is left of it without the channels is an ordinary draft.
it('reads both shapes of an old conversation process and takes the removed steps out', () => {
  const long = workflowDocument.parse(conversation);
  const nodes = long.nodes.slice(0, 2);
  const short = workflowDocument.parse({ ...long, nodes, connections: connectSteps(nodes) });
  expect([long, short].flatMap(old => [usesRemovedSteps(old, false), usesRemovedSteps(old, true)])).toEqual([true, true, true, true]);
  expect(usesRemovedSteps(graph(), false)).toBe(false);
  expect(usesRemovedSteps(dailyMailGraph(), true)).toBe(false);
  for (const [old, left] of [[long, ['question', 'result']], [short, ['question']]] as const) {
    const repaired = withoutRemovedSteps(old, false);
    expect(usesRemovedSteps(repaired, true)).toBe(false);
    expect(repaired).toMatchObject({ schemaVersion: 1, id: old.id, name: old.name, project: old.project, trigger: { kind: 'manual' } });
    expect(repaired.nodes.map(node => node.id)).toEqual(left);
    expect(workflowDocument.parse(JSON.parse(JSON.stringify(repaired)))).toEqual(repaired);
    expect(() => withTrigger(old, { kind: 'manual' })).toThrow();
  }
});

// S8-04: the same pair for what read Sentry, GitLab and Jira. Only the released app has lost it.
it('takes the steps and the trigger of company systems out in the released app only', () => {
  const summary = summaryGraph('old-summary', 'billing', 'jira');
  const [collect, analyst, draft] = summary.nodes;
  const wait = { id: 'answer', name: 'Ожидание ответа', type: 'wait' as const, position: [400, 0] as [number, number],
    parameters: { source: 'jira' as const, target: 'PAY-12', timeoutMinutes: 60 } };
  const nodes = [collect!, analyst!, wait, draft!];
  const whole = workflowDocument.parse({ ...summary, memory: false, trigger: { kind: 'event', source: 'sentry', event: 'issue.created' }, nodes, connections: connectSteps(nodes) });
  const waiting = workflowDocument.parse({ ...summary, nodes: nodes.slice(1), connections: connectSteps(nodes.slice(1)) });
  const event = workflowDocument.parse({ ...waiting, trigger: whole.trigger, nodes: [analyst!], connections: {} });
  for (const old of [summary, whole, waiting, event]) {
    expect([usesRemovedSteps(old, false), usesRemovedSteps(old, true)]).toEqual([false, true]);
    expect(withoutRemovedSteps(old, false)).toEqual(old);
    const repaired = withoutRemovedSteps(old, true);
    expect(usesRemovedSteps(repaired, true)).toBe(false);
    expect(repaired).toMatchObject({ id: old.id, trigger: { kind: 'manual' }, nodes: old === event ? [analyst] : [analyst, draft] });
    expect(repaired.memory).toBe(old.memory);
  }
  const daily = withTrigger(withoutRemovedSteps(summary, true), { kind: 'schedule', cron: '0 9 * * *', timeZone: 'Europe/Moscow', catchUp: true });
  expect(withoutRemovedSteps(daily, true)).toEqual(daily);
  // S8-10: a wait for anything that names its own address is an ordinary step everywhere.
  const observed = { ...wait, parameters: { subject: { kind: 'page' as const, url: 'https://status.example/', login: false }, rule: { kind: 'changed' as const }, everyMinutes: 15, timeoutMinutes: 60 } };
  const following = [analyst!, observed, draft!], current = workflowDocument.parse({ ...summary, nodes: following, connections: connectSteps(following) });
  for (const live of [false, true]) {
    expect(usesRemovedSteps(current, live)).toBe(false);
    expect(withoutRemovedSteps(current, live)).toEqual(current);
  }
});
