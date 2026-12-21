import { describe, expect, it } from 'vitest';
import { defaultObservabilityLimits, type ObservabilityConnection, type PollableConnection } from '@flow/shared';
import { ApiFailure, type ApiRequest, type ApiResponse } from './company-api.js';
import { checkConnection } from './company-check.js';
import jiraServerInfo from './fixtures/company/jira-server-info.json' with { type: 'json' };
import jiraMyself from './fixtures/company/jira-myself.json' with { type: 'json' };
import jiraPermissions from './fixtures/company/jira-mypermissions.json' with { type: 'json' };
import sentryRoot from './fixtures/company/sentry-api-root.json' with { type: 'json' };
import sentryOrganization from './fixtures/company/sentry-organization.json' with { type: 'json' };
import sentryProjects from './fixtures/company/sentry-projects.json' with { type: 'json' };
import sentryIssues from './fixtures/company/sentry-issues.json' with { type: 'json' };
import gitlabVersion from './fixtures/company/gitlab-version.json' with { type: 'json' };
import gitlabProject from './fixtures/company/gitlab-project.json' with { type: 'json' };

// Recorded answers of each system, and the same requests answered as they are when the address,
// the token or the rights are wrong.
const json = (status: number, body: unknown): ApiResponse => ({ status, headers: { 'content-type': 'application/json' }, body: structuredClone(body) });
const portal = { status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><title>Портал компании</title>' };
const login = { status: 401, headers: { 'content-type': 'text/html' }, body: '<html>Войдите через SSO</html>' };
type Route = (request: ApiRequest) => ApiResponse | undefined;
const answer = (...routes: Route[]) => async (request: ApiRequest) => {
  for (const route of routes) { const response = route(request); if (response) return response; }
  return json(404, { message: '404 Not Found' });
};
const at = (path: string, response: ApiResponse | (() => never)): Route => request =>
  request.path === path ? (typeof response === 'function' ? response() : response) : undefined;
const now = Date.parse('2026-12-20T07:05:00Z');

const jira: PollableConnection = { kind: 'jira', name: 'jira', origin: 'https://tools.example.invalid/jira/', projects: ['PAY', 'OPS'],
  auth: { scheme: 'bearer', token: '${secret:jira}' } };
const sentry: PollableConnection = { kind: 'sentry', name: 'sentry', origin: 'https://sentry.example.invalid/', organization: 'acme',
  projects: ['billing', 'billing-api'], token: '${secret:sentry}' };
const gitlab: PollableConnection = { kind: 'gitlab', name: 'gitlab', origin: 'https://gitlab.example.invalid/', projects: ['payments/billing'],
  token: '${secret:gitlab}' };

const jiraOk = [at('rest/api/2/serverInfo', json(200, jiraServerInfo)), at('rest/api/2/myself', json(200, jiraMyself)),
  (request: ApiRequest) => request.path === 'rest/api/2/mypermissions' ? json(200, jiraPermissions) : undefined];
const sentryOk = [at('api/0/', json(200, sentryRoot)), at('api/0/organizations/acme/', json(200, sentryOrganization)),
  at('api/0/organizations/acme/projects/', json(200, sentryProjects)), at('api/0/organizations/acme/issues/', json(200, sentryIssues))];
const gitlabOk = [at('api/v4/version', json(200, gitlabVersion)), at('api/v4/projects/payments%2Fbilling', json(200, gitlabProject))];
const check = async (connection: PollableConnection | ObservabilityConnection, ...routes: Route[]) => {
  const { result, subject, name, checkedAt } = await checkConnection(connection, answer(...routes), now);
  expect({ name, checkedAt }).toEqual({ name: connection.name, checkedAt: '2026-12-20T07:05:00.000Z' });
  return subject ? [result, subject] : [result];
};

describe('connection check (S6-09)', () => {
  it('passes with the recorded answers of Jira, Sentry and GitLab', async () => {
    expect(await check(jira, ...jiraOk)).toEqual(['ok']);
    expect(await check(sentry, ...sentryOk)).toEqual(['ok']);
    expect(await check(gitlab, ...gitlabOk)).toEqual(['ok']);
  });

  it('tells a wrong address from a wrong token', async () => {
    // Another site at the address: a portal page, an SSO login, a JSON service that is not this system, nothing at all.
    for (const [connection, path] of [[jira, 'rest/api/2/serverInfo'], [sentry, 'api/0/'], [gitlab, 'api/v4/version']] as const) {
      expect(await check(connection, at(path, portal)), connection.kind).toEqual(['address']);
      expect(await check(connection, at(path, login)), connection.kind).toEqual(['address']);
      expect(await check(connection, at(path, json(200, { status: 'up' }))), connection.kind).toEqual(['address']);
      expect(await check(connection), connection.kind).toEqual(['address']);
      expect(await check(connection, at(path, () => { throw new ApiFailure('certificate'); })), connection.kind).toEqual(['certificate']);
      expect(await check(connection, at(path, () => { throw new ApiFailure('unreachable'); })), connection.kind).toEqual(['unreachable']);
    }
    // The system is there, but the token is not accepted.
    expect(await check(jira, at('rest/api/2/serverInfo', json(200, jiraServerInfo)), at('rest/api/2/myself', json(401, { errorMessages: ['Unauthorized'] }))))
      .toEqual(['credentials']);
    expect(await check(sentry, at('api/0/', json(401, { detail: 'Invalid token' })))).toEqual(['credentials']);
    expect(await check(gitlab, at('api/v4/version', json(401, { message: '401 Unauthorized' })))).toEqual(['credentials']);
    // A wrong organization slug is part of the address.
    expect(await check(sentry, at('api/0/', json(200, sentryRoot)), at('api/0/organizations/acme/', json(404, { detail: 'The requested resource does not exist' }))))
      .toEqual(['address']);
  });

  it('names the project the token cannot use', async () => {
    const noComments = structuredClone(jiraPermissions);
    noComments.permissions.ADD_COMMENTS.havePermission = false;
    expect(await check(jira, request => request.path === 'rest/api/2/mypermissions' && request.query.some(([, value]) => value === 'OPS')
      ? json(200, noComments) : undefined, ...jiraOk)).toEqual(['permissions', 'OPS']);
    expect(await check(jira, request => request.path === 'rest/api/2/mypermissions' && request.query.some(([, value]) => value === 'PAY')
      ? json(404, { errorMessages: ['No project could be found with key \'PAY\'.'] }) : undefined, ...jiraOk)).toEqual(['permissions', 'PAY']);
    expect(await check(sentry, at('api/0/organizations/acme/projects/', json(200, sentryProjects.filter(item => item.slug !== 'billing-api'))), ...sentryOk))
      .toEqual(['permissions', 'billing-api']);
    expect(await check(sentry, at('api/0/organizations/acme/issues/', json(403, { detail: 'You do not have permission to perform this action.' })), ...sentryOk))
      .toEqual(['permissions', 'billing']);
    expect(await check(sentry, at('api/0/organizations/acme/', json(403, { detail: 'You do not have permission to perform this action.' })), ...sentryOk))
      .toEqual(['permissions']);
    const reporter = { ...gitlabProject, permissions: { project_access: { access_level: 20, notification_level: 3 }, group_access: null } };
    expect(await check(gitlab, at('api/v4/projects/payments%2Fbilling', json(200, reporter)), ...gitlabOk)).toEqual(['permissions', 'payments/billing']);
    expect(await check(gitlab, at('api/v4/projects/payments%2Fbilling', json(404, { message: '404 Project Not Found' })), ...gitlabOk))
      .toEqual(['permissions', 'payments/billing']);
  });
});

describe('connections agents read (S6-17.6)', () => {
  const limits = defaultObservabilityLimits;
  const grafana: ObservabilityConnection = { kind: 'grafana', name: 'grafana', origin: 'https://grafana.example.invalid/', datasources: ['prom-main'], token: '${secret:g}', limits };
  const logs: ObservabilityConnection = { kind: 'elasticsearch', name: 'logs', origin: 'https://logs.example.invalid/', indices: ['logs-checkout-*', 'logs-pay*'], limits,
    auth: { scheme: 'apiKey', key: '${secret:l}' } };
  const traces: ObservabilityConnection = { kind: 'jaeger', name: 'traces', origin: 'https://jaeger.example.invalid/', services: ['checkout'], limits };
  const health = at('api/health', json(200, { database: 'ok', version: '11.4.0', commit: 'abc' })), search = at('api/search', json(200, []));
  const source = (type: string) => at('api/datasources/uid/prom-main', json(200, { uid: 'prom-main', type }));
  const found = (total: number) => json(200, { took: 1, _shards: { total }, hits: { total: { value: 0 }, hits: [] } });
  const services = (data: string[]) => at('api/services', json(200, { data, total: data.length }));

  it('passes when every data source, index and service is open', async () => {
    expect(await check(grafana, health, search, source('prometheus'))).toEqual(['ok']);
    expect(await check(logs, at('logs-checkout-%2A/_search', found(3)), at('logs-pay%2A/_search', found(1)))).toEqual(['ok']);
    expect(await check(traces, services(['checkout', 'payments']))).toEqual(['ok']);
    expect(await check({ ...traces, services: [] }, services([]))).toEqual(['ok']);
  });
  it('accepts a Grafana token of the Viewer role', async () => {
    const closed = at('api/datasources/uid/prom-main', json(403, { message: 'Permissions needed: datasources:read' }));
    const settings = (type: string) => at('api/frontend/settings', json(200, { datasources: { Prometheus: { uid: 'prom-main', type } } }));
    expect(await check(grafana, health, search, closed, settings('prometheus'))).toEqual(['ok']);
    expect(await check(grafana, health, search, closed, settings('postgres'))).toEqual(['incompatible', 'prom-main']);
  });
  it('names what to fix', async () => {
    for (const [connection, path] of [[grafana, 'api/health'], [logs, 'logs-checkout-%2A/_search'], [traces, 'api/services']] as const) {
      expect(await check(connection, at(path, portal)), connection.kind).toEqual(['address']);
      expect(await check(connection, at(path, json(200, { status: 'up' }))), connection.kind).toEqual(['address']);
    }
    expect(await check(grafana, health, at('api/search', json(401, { message: 'Invalid API key' })))).toEqual(['credentials']);
    expect(await check(grafana, health, search, source('postgres'))).toEqual(['incompatible', 'prom-main']);
    expect(await check(logs, at('logs-checkout-%2A/_search', found(3)), at('logs-pay%2A/_search', json(403, { error: {} })))).toEqual(['permissions', 'logs-pay']);
    expect(await check(logs, at('logs-checkout-%2A/_search', found(0)))).toEqual(['permissions', 'logs-checkout']);
    expect(await check(traces, services(['payments']))).toEqual(['permissions', 'checkout']);
  });
});
