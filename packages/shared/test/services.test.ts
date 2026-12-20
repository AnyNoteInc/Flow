import { describe, expect, it } from 'vitest';
import {
  companyCursor, connectSteps, connectorCursor, defaultObservabilityLimits, defaultPollLimits, elasticsearchConnection, ewsCursor, exchangeConnection, gitlabConnection, grafanaConnection,
  jaegerConnection, jiraConnection, jiraIssueSummary, pollLimits, sentryEventSummary, serviceCheck, sentryConnection, serviceConnections, serviceOrigin, workflowDocument,
} from '../src/index.js';
import type { GraphNode } from '../src/index.js';

const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
const limits = defaultObservabilityLimits;
const sentry = { kind: 'sentry', name: 'sentry', origin: 'https://sentry.example/', organization: 'acme', projects: ['billing-api'], token: '${secret:sentry}' };
const gitlab = { kind: 'gitlab', name: 'gitlab', origin: 'https://gitlab.example/', projects: ['payments/billing-api'], token: '${secret:gitlab}' };
const jira = { kind: 'jira', name: 'jira', origin: 'https://tools.example/jira/', projects: ['PAY'], auth: { scheme: 'bearer', token: '${secret:jira}' } };

describe('company connections (S6-02)', () => {
  it('takes HTTPS addresses with a path prefix and nothing that could carry a credential or escape', () => {
    for (const url of ['https://sentry.example/', 'https://tools.example/jira/', 'https://10.0.0.5:8443/gitlab/'])
      expect(serviceOrigin.safeParse(url).success, url).toBe(true);
    for (const url of ['http://sentry.example/', 'https://sentry.example', 'https://tools.example/jira', 'https://u:p@sentry.example/',
      'https://sentry.example/?token=x', 'https://sentry.example/#x', 'https://tools.example//jira/', 'https://tools.example/a/../b/', 'sentry.example'])
      expect(serviceOrigin.safeParse(url).success, url).toBe(false);
  });

  it('keeps tokens and passwords as references only', () => {
    expect(sentryConnection.safeParse(sentry).success).toBe(true);
    expect(sentryConnection.safeParse({ ...sentry, token: 'sntrys_live_value' }).success).toBe(false);
    expect(gitlabConnection.safeParse(gitlab).success).toBe(true);
    expect(gitlabConnection.safeParse({ ...gitlab, projects: ['billing-api'] }).success).toBe(false);
    expect(gitlabConnection.safeParse({ ...gitlab, projects: ['a/../b'] }).success).toBe(false);
    expect(jiraConnection.safeParse(jira).success).toBe(true);
    expect(jiraConnection.safeParse({ ...jira, auth: { scheme: 'basic', user: 'svc', password: '${secret:jira-password}' } }).success).toBe(true);
    expect(jiraConnection.safeParse({ ...jira, auth: { scheme: 'basic', user: 'svc', password: 'hunter2' } }).success).toBe(false);
    expect(jiraConnection.safeParse({ ...jira, projects: ['pay'] }).success).toBe(false);
    expect(sentryConnection.safeParse({ ...sentry, projects: ['a', 'a'] }).success).toBe(false);
    expect(sentryConnection.safeParse({ ...sentry, ca }).success).toBe(true);
    expect(sentryConnection.safeParse({ ...sentry, ca: 'not a certificate' }).success).toBe(false);
  });

  it('points Exchange at the EWS endpoint of the company server', () => {
    const exchange = { kind: 'exchange', name: 'mail', ews: 'https://mail.example/EWS/Exchange.asmx', mailbox: 'anna@example.com',
      auth: { scheme: 'ntlm', user: 'CORP\\anna', password: '${secret:exchange}' } };
    expect(exchangeConnection.safeParse(exchange).success).toBe(true);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { ...exchange.auth, user: 'anna@corp.example', scheme: 'basic' } }).success).toBe(true);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { scheme: 'negotiate' } }).success).toBe(true);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { scheme: 'negotiate', password: '${secret:exchange}' } }).success).toBe(false);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { ...exchange.auth, password: 'hunter2' } }).success).toBe(false);
    for (const ews of ['https://mail.example/owa/', 'http://mail.example/EWS/Exchange.asmx', 'https://mail.example/EWS/Exchange.asmx?x=1'])
      expect(exchangeConnection.safeParse({ ...exchange, ews }).success, ews).toBe(false);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { ...exchange.auth, scheme: 'kerberos' } }).success).toBe(false);
    expect(exchangeConnection.safeParse({ ...exchange, auth: { ...exchange.auth, user: 'CORP\\anna\\x' } }).success).toBe(false);
    for (const cursor of ['b:', 's:H4sIAAA=', 'b:' + 'A'.repeat(32768)]) expect(ewsCursor.safeParse(cursor).success, cursor.slice(0, 12)).toBe(true);
    for (const cursor of ['', 's', 'x:AAAA', 's:AA', 's:<x/>', 'b:' + 'A'.repeat(32772)]) expect(ewsCursor.safeParse(cursor).success, cursor.slice(0, 12)).toBe(false);
  });

  it('bounds every observability read and never opens all indices', () => {
    expect(grafanaConnection.safeParse({ kind: 'grafana', name: 'grafana', origin: 'https://grafana.example/', token: '${secret:grafana}',
      datasources: ['prometheus'], limits }).success).toBe(true);
    const elastic = { kind: 'elasticsearch', name: 'logs', origin: 'https://es.example/', indices: ['logs-billing-*'], limits,
      auth: { scheme: 'apiKey', key: '${secret:es}' } };
    expect(elasticsearchConnection.safeParse(elastic).success).toBe(true);
    for (const indices of [['*'], ['*logs'], ['logs,other'], []]) expect(elasticsearchConnection.safeParse({ ...elastic, indices }).success, indices.join()).toBe(false);
    expect(elasticsearchConnection.safeParse({ ...elastic, limits: { ...limits, timeoutSeconds: 600 } }).success).toBe(false);
    expect(elasticsearchConnection.safeParse({ ...elastic, limits: { ...limits, maxBytes: 64 * 1024 * 1024 } }).success).toBe(false);
    expect(jaegerConnection.safeParse({ kind: 'jaeger', name: 'traces', origin: 'https://jaeger.example/', services: [], limits }).success).toBe(true);
  });

  it('names connections uniquely across kinds', () => {
    expect(serviceConnections.safeParse([sentry, gitlab, jira]).success).toBe(true);
    expect(serviceConnections.safeParse([sentry, { ...gitlab, name: 'sentry' }]).success).toBe(false);
  });
});


describe('company polling (S6-06)', () => {
  it('keeps a position in time and id, with the start of the pass no later than the position', () => {
    for (const cursor of ['at:1797750000000', 'at:1797750000000-10241', 'at:1797750000000-10241.1797740000000', 'at:1797750000000.1797750000000'])
      expect(companyCursor.safeParse(cursor).success, cursor).toBe(true);
    for (const cursor of ['at:179775000000', 'at:1797750000000-0', 'at:1797750000000-1234567890123456', 'at:1797750000000.1797760000000',
      'at:1797750000000-5.', 'at:01797750000000', 'at:1797750000000 ', 'from:1797750000000'])
      expect(companyCursor.safeParse(cursor).success, cursor).toBe(false);
    // Recorded sources keep their counters next to the new positions.
    for (const cursor of ['sample:241', 'batch:2', 'at:1797750000000-7.1797740000000'])
      expect(connectorCursor.safeParse(cursor).success, cursor).toBe(true);
  });

  it('bounds how hard one poll presses a company API', () => {
    expect(pollLimits.parse(defaultPollLimits)).toEqual({ pageSize: 50, maxPages: 5, settleSeconds: 30 });
    for (const value of [{ ...defaultPollLimits, pageSize: 5 }, { ...defaultPollLimits, pageSize: 101 }, { ...defaultPollLimits, maxPages: 0 },
      { ...defaultPollLimits, maxPages: 21 }, { ...defaultPollLimits, settleSeconds: 301 }, { ...defaultPollLimits, extra: 1 }])
      expect(pollLimits.safeParse(value).success, JSON.stringify(value)).toBe(false);
    expect(jiraConnection.safeParse({ ...jira, polling: { pageSize: 100, maxPages: 20, settleSeconds: 0 } }).success).toBe(true);
    expect(sentryConnection.safeParse({ ...sentry, polling: { pageSize: 100 } }).success).toBe(false);
  });
});

describe('Sentry and Jira of the company (S6-09)', () => {
  it('keeps a check result with the project it stopped at', () => {
    const base = { name: 'jira', result: 'permissions', checkedAt: '2026-12-20T07:05:00.000Z' };
    for (const subject of ['PAY', 'payments/billing', 'billing-api']) expect(serviceCheck.safeParse({ ...base, subject }).success, subject).toBe(true);
    for (const subject of ['', '../x', 'a b', 'x'.repeat(256)]) expect(serviceCheck.safeParse({ ...base, subject }).success, subject).toBe(false);
    expect(serviceCheck.safeParse({ ...base, result: 'conflict' }).success).toBe(false);
  });

  it('bounds what an agent sees of a Sentry event and a Jira issue', () => {
    const event = { issue: '4241', event: 'a'.repeat(32), at: '2026-12-20T07:00:06.000Z', platform: 'node',
      exceptions: [{ type: 'TypeError', value: 'x', frames: [{ file: 'a.ts', function: 'f', line: 1, inApp: true }] }], tags: [{ key: 'release', value: '1' }] };
    expect(sentryEventSummary.safeParse(event).success).toBe(true);
    for (const change of [{ tags: [{ key: 'user', value: 'email' }] }, { exceptions: Array(6).fill(event.exceptions[0]) },
      { exceptions: [{ ...event.exceptions[0], frames: Array(41).fill(event.exceptions[0]!.frames[0]) }] }, { request: {} }, { event: 'not-an-id' }])
      expect(sentryEventSummary.safeParse({ ...event, ...change }).success, JSON.stringify(change).slice(0, 60)).toBe(false);
    const issue = { key: 'PAY-241', summary: 'Оплата', status: 'In Progress', type: 'Bug' };
    expect(jiraIssueSummary.safeParse(issue).success).toBe(true);
    for (const change of [{ key: 'pay-241' }, { summary: '' }, { description: 'x' }])
      expect(jiraIssueSummary.safeParse({ ...issue, ...change }).success, JSON.stringify(change)).toBe(false);
  });
});

describe('process memory (S6-02)', () => {
  it('keeps a memory switch on each process', () => {
    const nodes: GraphNode[] = [
      { id: 'summary', name: 'Сводка', type: 'agent', position: [0, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй ошибки.' } },
      { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
    ];
    const graph = { schemaVersion: 1, id: 'error-triage', name: 'Разбор ошибок', project: 'billing', trigger: { kind: 'manual' },
      nodes, connections: connectSteps(nodes), deployment: 'team' };
    expect(workflowDocument.safeParse(graph).success).toBe(true);
    expect(workflowDocument.safeParse({ ...graph, memory: false }).success).toBe(true);
    expect(workflowDocument.safeParse({ ...graph, memory: 'yes' }).success).toBe(false);
  });
});
