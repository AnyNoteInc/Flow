import { expect, it } from 'vitest';
import { dailyMailGraph, editableWorkflowId, graphRevision, incomingEvent, isDailyMail, isExchangeMail, requests, runStep, runSummary, nodeRequest, summaryGraph, workflowDocument } from '../src/index.js';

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
  for (const prompt of ['={{ $env.PATH }}', '${secret:example}', 'password=example', '{"password":"sample"}', '%22password%22%3A%22sample%22', 'Bearer example', 'https://test.invalid']) {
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
