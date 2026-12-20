import { describe, expect, it } from 'vitest';
import {
  agentHostConfig, agentTask, connectSteps, defaultLocalResources, defaultLocalServerSettings, defaultObservabilityLimits, elasticsearchConnection, exchangeConnection,
  gitlabConnection, grafanaConnection, imageMirror, requests, jaegerConnection, jiraConnection, localProtocolVersion, localRequest, localResponse,
  localServerStatus, localServerUrl, pollCursor, pollSchedule, sentryConnection, serviceConnections, serviceOrigin, teamServerConfig, teamSettings,
  workflowDocument,
} from '../src/index.js';
import type { GraphNode } from '../src/index.js';

const id = () => crypto.randomUUID();
const now = new Date().toISOString();
const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
const limits = defaultObservabilityLimits;
const sentry = { kind: 'sentry', name: 'sentry', origin: 'https://sentry.example/', organization: 'acme', projects: ['billing-api'], token: '${secret:sentry}' };
const gitlab = { kind: 'gitlab', name: 'gitlab', origin: 'https://gitlab.example/', projects: ['payments/billing-api'], token: '${secret:gitlab}' };
const jira = { kind: 'jira', name: 'jira', origin: 'https://tools.example/jira/', projects: ['PAY'], auth: { scheme: 'bearer', token: '${secret:jira}' } };
const agent = { state: 'running', login: 'signed-in', computerUse: true } as const;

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
      user: 'CORP\\anna', auth: 'ntlm', password: '${secret:exchange}' };
    expect(exchangeConnection.safeParse(exchange).success).toBe(true);
    expect(exchangeConnection.safeParse({ ...exchange, user: 'anna@corp.example', auth: 'basic' }).success).toBe(true);
    for (const ews of ['https://mail.example/owa/', 'http://mail.example/EWS/Exchange.asmx', 'https://mail.example/EWS/Exchange.asmx?x=1'])
      expect(exchangeConnection.safeParse({ ...exchange, ews }).success, ews).toBe(false);
    expect(exchangeConnection.safeParse({ ...exchange, auth: 'kerberos' }).success).toBe(false);
    expect(exchangeConnection.safeParse({ ...exchange, user: 'CORP\\anna\\x' }).success).toBe(false);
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

describe('local server (S6-02)', () => {
  it('listens on the host loopback only and needs it in the local deployment mode', () => {
    expect(localServerUrl.safeParse('https://127.0.0.1:18788/').success).toBe(true);
    for (const url of ['https://flow.example/', 'https://localhost:18788/', 'http://127.0.0.1:18788/'])
      expect(localServerUrl.safeParse(url).success, url).toBe(false);
    const device = { id: id(), server: id(), credential: '${secret:local-device}' };
    expect(teamSettings.safeParse({ mode: 'local', server: 'https://127.0.0.1:18788/', device }).success).toBe(true);
    expect(teamSettings.safeParse({ mode: 'local', server: 'https://flow.example/', device }).success).toBe(false);
    expect(teamSettings.safeParse({ mode: 'local', server: null, device: null }).success).toBe(false);
  });

  it('does not let the renderer switch to the local server by naming the mode', () => {
    expect(requests['team.mode'].args.safeParse(['team']).success).toBe(true);
    expect(requests['team.mode'].args.safeParse(['local']).success).toBe(false);
  });

  it('describes resources, mirrors and the status the settings show', () => {
    expect(defaultLocalServerSettings).toEqual({ resources: { cpus: 2, memoryGiB: 4, diskGiB: 20 } });
    expect(imageMirror.safeParse({ registry: 'registry.example:5000' }).success).toBe(true);
    expect(imageMirror.safeParse({ vm: 'https://mirror.example/debian/', ca }).success).toBe(true);
    expect(imageMirror.safeParse({}).success).toBe(false);
    expect(imageMirror.safeParse({ registry: 'https://registry.example' }).success).toBe(false);
    const running = { state: 'running', resources: defaultLocalResources, server: 'https://127.0.0.1:18788/', agent, failures: 0, problem: null, checkedAt: now };
    expect(localServerStatus.safeParse(running).success).toBe(true);
    expect(localServerStatus.safeParse({ ...running, server: null }).success).toBe(false);
    expect(localServerStatus.safeParse({ ...running, state: 'failed', problem: null }).success).toBe(false);
    expect(localServerStatus.safeParse({ ...running, state: 'failed', server: null, problem: 'crashloop', failures: 3 }).success).toBe(true);
  });

  it('speaks a closed protocol with flow-local and never returns a secret value', () => {
    expect(localRequest.safeParse({ type: 'hello', id: id(), protocol: localProtocolVersion, app: '0.6.0' }).success).toBe(true);
    expect(localRequest.safeParse({ type: 'enable', id: id(), resources: defaultLocalResources }).success).toBe(true);
    expect(localRequest.safeParse({ type: 'secret.set', id: id(), name: 'sentry', value: 'sntrys_value' }).success).toBe(true);
    expect(localRequest.safeParse({ type: 'secret.get', id: id(), name: 'sentry' }).success).toBe(false);
    expect(localRequest.safeParse({ type: 'disable', id: id() }).success).toBe(false);
    expect(localRequest.safeParse({ type: 'status', id: id(), extra: 1 }).success).toBe(false);
    expect(localResponse.safeParse({ type: 'secrets', id: id(), names: ['sentry', 'gitlab'] }).success).toBe(true);
    expect(localResponse.safeParse({ type: 'secrets', id: id(), names: ['sentry'], values: ['x'] }).success).toBe(false);
    expect(localResponse.safeParse({ type: 'paired', id: id(), server: 'https://127.0.0.1:18788/', ca,
      token: 'flt_' + 'a'.repeat(43) }).success).toBe(true);
    expect(localResponse.safeParse({ type: 'paired', id: id(), server: 'https://flow.example/', ca, token: 'flt_' + 'a'.repeat(43) }).success).toBe(false);
    expect(localResponse.safeParse({ type: 'login', id: id(), url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', expiresAt: now }).success).toBe(true);
    expect(localResponse.safeParse({ type: 'login', id: id(), url: 'http://auth.example/', code: 'ABCD-1234', expiresAt: now }).success).toBe(false);
    expect(localResponse.safeParse({ type: 'error', id: id(), code: 'keychain' }).success).toBe(true);
  });

  it('polls only connections the core knows and keeps cursors opaque', () => {
    const base = {
      listen: { host: '127.0.0.1', port: 8788 }, tls: null, n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n}' }, enrollmentHours: 24,
    };
    const schedule = { connection: 'sentry', intervalSeconds: 60, catchUpHours: 24 };
    expect(teamServerConfig.safeParse({ ...base, connections: [sentry, gitlab, jira], polling: [schedule] }).success).toBe(true);
    expect(teamServerConfig.safeParse({ ...base, connections: [gitlab], polling: [schedule] }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...base, connections: [sentry], polling: [schedule, schedule] }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...base, connections: [{ ...sentry, kind: 'grafana' }] }).success).toBe(false);
    expect(pollSchedule.safeParse({ ...schedule, intervalSeconds: 5 }).success).toBe(false);
    expect(pollCursor.safeParse({ connection: 'gitlab', scope: 'payments/billing-api', position: '2026-12-20T10:00:00Z#481', updatedAt: now }).success).toBe(true);
    expect(pollCursor.safeParse({ connection: 'gitlab', scope: 'billing', position: 'with space', updatedAt: now }).success).toBe(false);
  });

  it('carries the process memory switch to the agent service', () => {
    const lease = { leaseId: id(), hostId: 'laptop', runId: id(), executionId: '42', slot: 0, screen: false, expiresAt: now };
    const start = { kind: 'thread.start', taskId: id(), lease, role: 'developer', step: 'Сводка', model: 'gpt-5', prompt: 'Разбери ошибку', input: 'Событие' };
    expect(agentTask.safeParse(start).success).toBe(true);
    expect(agentTask.safeParse({ ...start, memory: true }).success).toBe(true);
    expect(agentHostConfig.safeParse({ hostId: 'laptop', listen: { host: '127.0.0.1', port: 8790 }, slots: 2, computerUse: true, mode: 'replay',
      token: '${secret:agent}', leaseMinutes: 60, memory: true }).success).toBe(true);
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
