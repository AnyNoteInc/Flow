import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { defaultObservabilityLimits, observabilityToolOutputs } from '@flow/shared';
import type { ApiRequest } from './company-api.js';
import { jiraCommentDigest } from './company-jira.js';
import { companyQueryWorker, companyWorker, type WorkerPort } from './company-worker.js';
import { recordedObservability } from './observability-recording.js';

const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let dir = '', ca = '', origin = '';
let server: Server, holdMs = 0;
const seen: Array<{ url?: string; authorization?: string }> = [];

beforeAll(async () => {
  if (!openssl) return;
  dir = mkdtempSync(join(tmpdir(), 'flow-worker-'));
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Flow Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  writeFileSync(join(dir, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
  server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) }, (request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    if (holdMs) return void setTimeout(() => response.destroy(), holdMs).unref();
    response.writeHead(200, { 'content-type': 'application/json', date: new Date(Date.UTC(2026, 11, 20, 9)).toUTCString() });
    response.end(request.url?.startsWith('/gitlab/api/v4/version') ? '{"version":"17.5.0"}' :
      request.url?.startsWith('/gitlab/api/v4/projects/') ? '{"id":7,"path_with_namespace":"payments/billing-api","default_branch":"main","archived":false,"permissions":{"project_access":{"access_level":30}}}' : '[]');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${(server.address() as { port: number }).port}/gitlab/`;
});
afterAll(() => { server?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

/** A fake core: answers every request for a secret with the current value, or with none. */
function pair() {
  const outbox: unknown[] = [];
  const answered: string[] = [];
  let receive: (event: { data: unknown }) => void = () => {};
  const state = { authorization: undefined as string | undefined };
  const port: WorkerPort = {
    postMessage(message) {
      const request = message as { type?: string; id?: string; name?: string };
      if (request?.type !== 'company.secret') return void outbox.push(message);
      answered.push(request.name!);
      const value = state.authorization;
      setImmediate(() => receive({ data: { type: 'company.secret', id: request.id, ...(value && { authorization: value }) } }));
    },
    on: (_event, listener) => { receive = listener; },
  };
  const next = async (match: (message: unknown) => boolean) => {
    for (let index = 0; index < 600; index++) {
      const found = outbox.findIndex(match);
      if (found >= 0) return outbox.splice(found, 1)[0] as Record<string, unknown>;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('No message: ' + JSON.stringify(outbox).slice(0, 400));
  };
  return { port, send: (data: unknown) => receive({ data }), next, outbox, answered, state };
}
const gitlab = (address: string, extra = {}) => ({ kind: 'gitlab', name: 'gitlab-main', origin: address, projects: ['payments/billing-api'],
  token: '${secret:company.gitlab-main.token}', ...extra });
const typed = (type: string) => (message: unknown) => (message as { type?: string })?.type === type;

it('asks the core for the Authorization value on every request and keeps none', async () => {
  const requests: string[] = [];
  const { port, send, next, answered, state } = pair();
  companyWorker(port, { guard: false, transport: (_connection, authorization) => async request => {
    requests.push(await authorization());
    const project = request.path.startsWith('api/v4/projects/') && !request.path.includes('/pipelines');
    return { status: 200, headers: { date: new Date(Date.UTC(2026, 11, 20, 9)).toUTCString() },
      body: project ? { id: 7, path_with_namespace: 'payments/billing-api', default_branch: 'main' } : [] };
  } });
  send({ type: 'company.config', connections: [gitlab('https://gitlab.company.test/')] });
  for (const [index, token] of ['Bearer first', 'Bearer second'].entries()) {
    state.authorization = token;
    const id = randomUUID();
    send({ type: 'read', id, source: 'gitlab', after: index ? 'at:1797757200000' : null });
    expect(await next(typed('page'))).toMatchObject({ id, page: { source: 'gitlab' } });
  }
  expect(new Set(requests)).toEqual(new Set(['Bearer first', 'Bearer second']));
  expect(requests).toHaveLength(answered.length);
  expect(new Set(answered)).toEqual(new Set(['gitlab-main']));
  // Without an answer from the core the request fails as a credential problem and nothing is read.
  state.authorization = undefined;
  const before = requests.length;
  const id = randomUUID();
  send({ type: 'read', id, source: 'gitlab', after: 'at:1797757200000' });
  expect(await next(typed('error'))).toEqual({ type: 'error', id, reason: 'credentials' });
  expect(requests).toHaveLength(before);
});

it('reads no source without a connection and serves no recorded examples', async () => {
  const { port, send, next } = pair();
  companyWorker(port, { guard: false, transport: () => async () => { throw new Error('No request expected'); } });
  send({ type: 'company.config', connections: [gitlab('https://gitlab.company.test/')] });
  const jira = randomUUID(), example = randomUUID();
  send({ type: 'read', id: jira, source: 'jira', after: null });
  expect(await next(typed('error'))).toEqual({ type: 'error', id: jira, reason: 'address' });
  send({ type: 'read', id: example, source: 'gitlab', after: 'at:1797757200000', example: { source: 'gitlab', action: 'merged' } });
  expect(await next(typed('error'))).toEqual({ type: 'error', id: example, reason: 'address' });
});

it.skipIf(!openssl)('opens sockets only to the configured address, over the company CA', async () => {
  const { port, send, next, outbox, state } = pair();
  const worker = companyWorker(port, { secretTimeoutMs: 2000 });
  try {
    send({ type: 'company.config', connections: [gitlab(origin, { ca })] });
    state.authorization = 'Bearer glpat-test';
    const id = randomUUID();
    send({ type: 'company.check', id, name: 'gitlab-main' });
    expect(await next(typed('company.checked'))).toMatchObject({ id, check: { name: 'gitlab-main', result: 'ok' } });
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(item => item.authorization === 'Bearer glpat-test')).toBe(true);
    // Any other destination is refused before DNS, and the core hears about it.
    expect(() => connect(443, 'gitlab.elsewhere.test')).toThrow('External transport disabled');
    expect(outbox).toContain('network.blocked');
  } finally { worker.close(); }
});

it.skipIf(!openssl).each(['gitlab.company.test', 'localhost.company.test', 'notlocalhost'])('keeps the test profile on loopback when a connection names %s', async host => {
  const { port, send, next, state } = pair();
  const worker = companyWorker(port, { loopback: true });
  try {
    state.authorization = 'Bearer glpat-test';
    send({ type: 'company.config', connections: [gitlab('https://' + host + '/')] });
    const id = randomUUID();
    send({ type: 'company.check', id, name: 'gitlab-main' });
    expect(await next(message => message === 'network.blocked')).toBe('network.blocked');
    expect(await next(typed('company.checked'))).toMatchObject({ id, check: { result: 'unreachable' } });
  } finally { worker.close(); }
});

it('posts an approved comment only to an issue of a project the Jira connection names, and only the approved text', async () => {
  const { port, send, next } = pair();
  const requests: ApiRequest[] = [];
  const worker = companyWorker(port, { guard: false, transport: () => async request => {
    requests.push(request);
    return { status: 200, headers: {}, body: request.method ? { id: '9001' } : { comments: [] } };
  } });
  send({ type: 'company.config', connections: [{ kind: 'jira', name: 'jira', origin: 'https://jira.test/', projects: ['PAY'], auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } }] });
  const ask = async (issue: string, body: string, approved = body) => {
    const id = randomUUID();
    send({ type: 'company.comment', id, name: 'jira', input: { issue, body, key: 'card:1', digest: jiraCommentDigest(issue, approved) } });
    return next(message => (message as { id?: string }).id === id);
  };
  await expect(ask('PAY-12', 'Готово')).resolves.toMatchObject({ type: 'company.commented', comment: '9001' });
  expect(requests.filter(item => item.method)).toHaveLength(1);
  await expect(ask('HR-1', 'Готово')).resolves.toMatchObject({ type: 'company.refused', reason: 'address' });
  await expect(ask('PAY-12', 'Другой текст', 'Готово')).resolves.toMatchObject({ type: 'company.refused' });
  expect(requests.filter(item => item.method)).toHaveLength(1);
  worker.close();
});

it('writes an approved change only to a project the GitLab connection names', async () => {
  const { port, send, next } = pair();
  const requests: ApiRequest[] = [];
  const worker = companyWorker(port, { guard: false, transport: () => async request => {
    requests.push(request);
    const answer = (status: number, body: unknown) => ({ status, headers: {}, body });
    if (request.path.endsWith('/merge_requests')) return request.method ? answer(201, { id: 1, iid: 5, title: 'Fix', state: 'opened',
      source_branch: 'flow/fix-1', target_branch: 'main', sha: 'c'.repeat(40), web_url: 'https://git.test/payments/billing-api/-/merge_requests/5' }) : answer(200, []);
    if (request.path.endsWith('/commits')) return answer(400, { message: 'refused by a push rule' });
    if (request.path.includes('/branches/')) return answer(404, {});
    return answer(200, { id: 7, path_with_namespace: 'payments/billing-api', default_branch: 'main', permissions: { project_access: { access_level: 30 }, group_access: null } });
  } });
  send({ type: 'company.config', connections: [{ kind: 'gitlab', name: 'gitlab', origin: 'https://git.test/', projects: ['payments/billing-api'], token: '${secret:company.gitlab.token}' }] });
  const commit = { project: 'payments/billing-api', branch: 'flow/fix-1', start: 'b'.repeat(40), key: 'run:1', message: 'Fix',
    actions: [{ action: 'delete', file_path: 'a.ts' }] };
  const merge = { project: 'payments/billing-api', branch: 'flow/fix-1', base: 'main', sha: 'c'.repeat(40), title: 'Fix', description: 'Text' };
  const ask = async (type: string, input: object, name = 'gitlab') => {
    const id = randomUUID();
    send({ type, id, name, input });
    return next(message => (message as { id?: string }).id === id);
  };
  await expect(ask('company.mergeRequest', merge)).resolves.toMatchObject({ type: 'company.opened', mr: { iid: 5 } });
  await expect(ask('company.commit', commit)).resolves.toMatchObject({ type: 'company.refused', reason: 'incompatible' });
  requests.length = 0;
  await expect(ask('company.commit', { ...commit, project: 'payments/ledger' })).resolves.toMatchObject({ type: 'company.refused', reason: 'address' });
  await expect(ask('company.mergeRequest', merge, 'other')).resolves.toMatchObject({ type: 'company.refused', reason: 'address' });
  expect(requests).toEqual([]);
  worker.close();
});

it('answers a question to Jaeger, Grafana or Elasticsearch with the projection of its tool and nothing else', async () => {
  const { port, send, next, outbox } = pair();
  const recorded = recordedObservability();
  const worker = companyQueryWorker(port, { guard: false, transport: () => recorded.transport });
  const limits = defaultObservabilityLimits;
  send({ type: 'company.config', connections: [{ kind: 'jaeger', name: 'traces', origin: 'https://jaeger.company.test/', services: [], limits }] });
  const query = (tool: string, input: object, name = 'traces') => { const id = randomUUID(); send({ type: 'company.query', id, name, tool, input }); return id; };
  const id = query('trace_get', { connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
  const answer = await next(typed('company.answer'));
  expect(answer).toMatchObject({ id, result: { ok: true } });
  observabilityToolOutputs.trace_get.parse((answer.result as { data: unknown }).data);
  query('logs_search', { connection: 'traces', query: 'x', from: '2026-12-18T06:00:00Z', to: '2026-12-18T07:00:00Z' });
  expect(await next(typed('company.answer'))).toMatchObject({ result: { ok: false, failure: { error: 'connection' } } });
  query('trace_get', { connection: 'traces', traceId: '../../api/admin' });
  expect(await next(typed('company.answer'))).toMatchObject({ result: { ok: false, failure: { error: 'incompatible' } } });
  // Neither an unknown connection nor a write of the other process is served here.
  query('trace_get', { connection: 'other', traceId: '4bf92f3577b34da6' }, 'other');
  send({ type: 'company.comment', id: randomUUID(), name: 'traces', input: {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(outbox).toEqual([]);
  expect(recorded.sent).toHaveLength(1);
  worker.close();
});

it.skipIf(!openssl)('sends no token to Jaeger without one, and keeps to the time and size of the connection', async () => {
  const { port, send, next, answered } = pair();
  const worker = companyQueryWorker(port);
  const connect = (limits: object) => send({ type: 'company.config', connections: [{ kind: 'jaeger', name: 'traces', origin, ca, services: [],
    limits: { ...defaultObservabilityLimits, ...limits } }] });
  const ask = async () => {
    send({ type: 'company.query', id: randomUUID(), name: 'traces', tool: 'trace_get', input: { connection: 'traces', traceId: 'a'.repeat(16) } });
    return ((await next(typed('company.answer'))).result as { failure: object }).failure;
  };
  try {
    seen.length = 0;
    connect({});
    expect(await ask()).toEqual({ error: 'incompatible' });
    expect(seen).toEqual([{ url: '/gitlab/api/traces/' + 'a'.repeat(16), authorization: undefined }]);
    expect(answered).toEqual([]);
    connect({ timeoutSeconds: 1 });
    holdMs = 3000;
    const started = Date.now();
    expect(await ask()).toEqual({ error: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(2500);
  } finally { holdMs = 0; worker.close(); }
});
