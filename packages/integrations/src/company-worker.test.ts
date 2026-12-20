import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { companyWorker, type WorkerPort } from './company-worker.js';

const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let dir = '', ca = '', origin = '';
let server: Server;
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

it.skipIf(!openssl)('keeps the test profile on loopback whatever a connection names', async () => {
  const { port, send, next, state } = pair();
  const worker = companyWorker(port, { loopback: true });
  try {
    state.authorization = 'Bearer glpat-test';
    send({ type: 'company.config', connections: [gitlab('https://gitlab.company.test/')] });
    const id = randomUUID();
    send({ type: 'company.check', id, name: 'gitlab-main' });
    expect(await next(message => message === 'network.blocked')).toBe('network.blocked');
    expect(await next(typed('company.checked'))).toMatchObject({ id, check: { result: 'unreachable' } });
  } finally { worker.close(); }
});
