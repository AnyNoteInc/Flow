import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { companyWorker, type ApiRequest } from '@flow/integrations';
import type { ServiceConnection } from '@flow/shared';
import { authorizationOf, companySources, type CompanyWorker } from './company-sources';

const gitlab: Extract<ServiceConnection, { kind: 'gitlab' }> = {
  kind: 'gitlab', name: 'gitlab-main', origin: 'https://gitlab.company.test/', projects: ['payments/billing-api'],
  token: '${secret:company.gitlab-main.token}',
};
const date = new Date(Date.UTC(2026, 11, 20, 9)).toUTCString();
let db: Storage, home: string, resolved: string[], requests: Array<ApiRequest & { authorization: string }>, killed: number;
const logs = { log: vi.fn() };
const vault = { resolve: vi.fn(async (ref: unknown, allowed: ReadonlySet<string>) => {
  const name = String(ref).slice(9, -1);
  if (!allowed.has(name) || allowed.size !== 1) throw new Error('forbidden');
  resolved.push(name);
  return 'glpat-' + resolved.length;
}) };

/** The worker logic of the connectors process, joined to the core in this process. */
function inProcess(script?: (message: unknown, reply: (value: unknown) => void) => boolean): CompanyWorker {
  const listeners: Array<(message: unknown) => void> = [];
  let receive: (event: { data: unknown }) => void = () => {};
  let exit = () => {};
  const reply = (value: unknown) => setImmediate(() => listeners.forEach(listener => listener(value)));
  const worker = companyWorker({ postMessage: reply, on: (_event, listener) => { receive = listener; } }, {
    guard: false,
    transport: (_connection, authorization) => async request => {
      requests.push({ ...request, authorization: await authorization() });
      const body = request.path === 'api/v4/version' ? { version: '17.5.0' } : request.path.startsWith('api/v4/projects/') ?
        { id: 7, path_with_namespace: 'payments/billing-api', default_branch: 'main', archived: false,
          permissions: { project_access: { access_level: 30 } } } : [];
      return { status: 200, headers: { date, 'content-type': 'application/json' }, body };
    },
  });
  return {
    postMessage: message => setImmediate(() => { if (!script?.(message, reply)) receive({ data: message }); }),
    on: (_event, listener) => { listeners.push(listener); },
    once: (_event, done) => { exit = done; },
    kill: () => { killed++; worker.close(); exit(); },
  };
}
function sources(fork = () => inProcess()) {
  const status = vi.fn();
  return { status, service: companySources({ db, vault, logs, fork, status, readTimeoutMs: 5000 }) };
}
const save = (connection: ServiceConnection, expected: number | null = null) => db.companyConnections.save(connection, expected);

beforeEach(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-sources-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  resolved = []; requests = []; killed = 0;
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('checks a connection through the process with a token read from the keychain for each request', async () => {
  save(gitlab);
  const { service } = sources();
  const check = await service.check('gitlab-main');
  expect(check).toMatchObject({ name: 'gitlab-main', result: 'ok' });
  expect(requests.length).toBeGreaterThan(1);
  expect(resolved).toEqual(requests.map(() => 'company.gitlab-main.token'));
  expect(requests.map(item => item.authorization)).toEqual(requests.map((_, index) => 'Bearer glpat-' + (index + 1)));
  await expect(service.check('jira')).rejects.toThrow();
  await service.close();
});

it('polls from a saved cursor and starts over when the address or the projects change', async () => {
  save(gitlab);
  const { service, status } = sources();
  const route = vi.fn(() => undefined);
  service.start(route, () => undefined);
  service.enable('gitlab');
  await vi.waitFor(() => expect(db.cursor('gitlab').read()).toMatch(/^at:/));
  expect(status).toHaveBeenCalledWith('gitlab', true);
  const cursor = db.cursor('gitlab').read();
  // Polling settings change: the same server and projects keep the position.
  const polling = { ...gitlab, polling: { pageSize: 20, maxPages: 2, settleSeconds: 30 } };
  service.changed(gitlab, save(polling, 1).connection);
  expect(db.cursor('gitlab').read()).toBe(cursor);
  const moved = { ...polling, origin: 'https://gitlab2.company.test/' };
  service.changed(polling, save(moved, 2).connection);
  expect(db.cursor('gitlab').read()).toBeNull();
  await vi.waitFor(() => expect(db.cursor('gitlab').read()).toMatch(/^at:/));
  db.companyConnections.remove('gitlab-main', 3);
  service.changed(moved, undefined);
  expect(db.cursor('gitlab').read()).toBeNull();
  expect(status).toHaveBeenLastCalledWith('gitlab', false);
  await service.close();
});

it('answers secrets only for connections it sent and stops a process that links elsewhere', async () => {
  save(gitlab);
  save({ kind: 'sentry', name: 'sentry', origin: 'https://sentry.company.test/', organization: 'company', projects: ['billing-api'],
    token: '${secret:company.sentry.token}' });
  const replies: unknown[] = [];
  const { service } = sources(() => inProcess((message, reply) => {
    const request = message as { type?: string; id?: string };
    if (request.type === 'company.config') {
      reply({ type: 'company.secret', id: crypto.randomUUID(), name: 'openai' });
      return false;
    }
    if (request.type === 'company.secret') { replies.push(message); return true; }
    if (request.type !== 'read') return false;
    reply({ type: 'page', id: request.id, page: { source: 'sentry', next: 'at:1797757200000', more: false, issues: [{
      id: '41', shortId: 'BILLING-1', project: { slug: 'billing-api' }, level: 'error', status: 'unresolved', title: 'TypeError',
      firstSeen: '2026-12-20T09:00:00Z', lastSeen: '2026-12-20T09:00:00Z' }], links: { 41: 'https://evil.test/issues/41/' } } });
    return true;
  }));
  service.start(() => undefined, () => undefined);
  service.enable('sentry');
  await vi.waitFor(() => expect(killed).toBe(1));
  expect(replies).toEqual([{ type: 'company.secret', id: expect.any(String) }]);
  expect(resolved).toEqual([]);
  expect(db.cursor('sentry').read()).toBeNull();
  await service.close();
});

it('signs Jira in with Basic only from the keychain password', async () => {
  const jira: Extract<ServiceConnection, { kind: 'jira' }> = { kind: 'jira', name: 'jira', origin: 'https://jira.company.test/', projects: ['PAY'],
    auth: { scheme: 'basic', user: 'svc-flow', password: '${secret:company.jira.password}' } };
  const value = await authorizationOf(jira, { resolve: async () => 'p@ss word' });
  expect(Buffer.from(value.slice(6), 'base64').toString()).toBe('svc-flow:p@ss word');
  expect(value.startsWith('Basic ')).toBe(true);
  await expect(authorizationOf(gitlab, { resolve: async () => 'bad token' })).rejects.toThrow();
  await expect(authorizationOf(gitlab, { resolve: async () => '' })).rejects.toThrow();
});

const change = { project: 'payments/billing-api', branch: 'flow/fix-1', start: 'b'.repeat(40), key: 'run:1', message: 'Fix',
  actions: [{ action: 'delete' as const, file_path: 'a.ts' }] };
const proposal = { project: 'payments/billing-api', branch: 'flow/fix-1', base: 'main', sha: 'c'.repeat(40), title: 'Fix', description: 'Text' };
/** A connectors process that answers writes from a script; undefined loses the answer by dying. */
function writer(answers: Array<object | undefined>) {
  const sent: { type: string; id: string }[] = [];
  const fork = (): CompanyWorker => {
    let listener: (message: unknown) => void = () => {}, exit = () => {};
    return {
      postMessage(message) {
        const request = message as { type: string; id: string };
        if (request.type === 'company.config') return;
        sent.push(request);
        const answer = answers.shift();
        setImmediate(() => answer ? listener({ id: request.id, ...answer }) : exit());
      },
      on: (_event, next) => { listener = next; }, once: (_event, done) => { exit = done; }, kill: () => { killed++; },
    };
  };
  return { service: companySources({ db, vault, logs, fork, status: vi.fn(), readTimeoutMs: 2000, retryMs: [1, 1] }), sent };
}

it('repeats an approved write after a lost answer and builds the link from the saved address', async () => {
  save(gitlab);
  const { service, sent } = writer([undefined, { type: 'company.committed', sha: 'c'.repeat(40) },
    { type: 'company.opened', mr: { iid: 5, title: 'Fix', url: 'https://elsewhere.test/payments/billing-api/-/merge_requests/5' } }]);
  const access = service.gitlab()!;
  await expect(access.commit(change)).resolves.toBe('c'.repeat(40));
  expect(sent.map(item => item.type)).toEqual(['company.commit', 'company.commit']);
  await expect(access.mergeRequest(proposal)).resolves.toEqual({ iid: 5, title: 'Fix',
    url: 'https://gitlab.company.test/payments/billing-api/-/merge_requests/5' });
  await service.close();
});

it('stops an approved write on a refusal, after three lost answers, and when the address changed', async () => {
  save(gitlab);
  const refused = writer([{ type: 'company.refused', reason: 'permissions' }]);
  await expect(refused.service.gitlab()!.commit(change)).rejects.toMatchObject({ reason: 'permissions' });
  expect(refused.sent).toHaveLength(1);
  await refused.service.close();
  const lost = writer([undefined, undefined, undefined, { type: 'company.committed', sha: 'c'.repeat(40) }]);
  await expect(lost.service.gitlab()!.commit(change)).rejects.toMatchObject({ reason: 'unreachable' });
  expect(lost.sent).toHaveLength(3);
  const before = lost.service.gitlab()!;
  save({ ...gitlab, origin: 'https://other.company.test/' }, 1);
  await expect(before.commit(change)).rejects.toMatchObject({ reason: 'address' });
  expect(lost.sent).toHaveLength(3);
  await lost.service.close();
});

// S6-15: Jira has no key for a comment, so a second request while the first is still at work would post a twin.
it('repeats a Jira comment only to look for it once its answer was lost', async () => {
  save(gitlab);
  db.companyConnections.save({ kind: 'jira', name: 'jira', origin: 'https://jira.company.test/', projects: ['PAY'],
    auth: { scheme: 'bearer', token: '${secret:company.jira.token}' } }, null);
  const input = { issue: 'PAY-1', body: 'Готово.', key: 'card:1', digest: 'a'.repeat(64) };
  const confirms = (sent: object[]) => sent.map(item => (item as { input: { confirm?: true } }).input.confirm ?? false);
  const found = writer([{ type: 'company.refused', reason: 'unreachable' }, undefined, { type: 'company.commented', comment: '9001' }]);
  await expect(found.service.jira()!.comment(input)).resolves.toBe('9001');
  expect(confirms(found.sent)).toEqual([false, false, true]);
  await found.service.close();
  const lost = writer([{ type: 'company.refused', reason: 'unconfirmed' }, { type: 'company.refused', reason: 'credentials' }]);
  await expect(lost.service.jira()!.comment(input)).rejects.toMatchObject({ reason: 'unconfirmed' });
  expect(confirms(lost.sent)).toEqual([false, true]);
  await lost.service.close();
});

it('never gives git a token for an address the connection no longer has', async () => {
  save(gitlab);
  let during = () => {};
  const service = companySources({ db, vault: { resolve: async () => { during(); return 'new-token'; } }, logs, fork: vi.fn(), status: vi.fn() });
  const access = service.gitlab()!;
  await expect(access.authorization()).resolves.toMatch(/^Basic /);
  during = () => { save({ ...gitlab, origin: 'https://other.company.test/' }, 1); during = () => {}; };
  await expect(access.authorization()).rejects.toMatchObject({ reason: 'address' });
  await expect(access.authorization()).rejects.toMatchObject({ reason: 'address' });
  await service.close();
});
