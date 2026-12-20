import { connect } from 'node:net';
import { createHmac } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openRelayQueue, type RelayQueue } from '@flow/db';
import { relayConfig as relayConfigSchema, relayPage, teamProtocolVersion, type RelayConfig } from '@flow/shared';
import { fileSecrets, main, startRelay, type Relay } from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/relay');
const device = 'device-11111111-2222-4333-8444-555555555555';
const secrets = {
  'relay-sentry': 'sentry-client-secret-'.padEnd(40, 's'), 'relay-gitlab': 'gitlab-shared-token-'.padEnd(40, 'g'),
  'relay-jira': 'jira-webhook-secret-'.padEnd(40, 'j'), 'relay-core': 'core-token-'.padEnd(40, 'c'), 'relay-device': 'device-token-'.padEnd(40, 'd'),
};
const config: RelayConfig = {
  listen: { host: '127.0.0.1', port: 0 }, tls: null, retentionDays: 14, hooksPerMinute: 20,
  sources: [
    { source: 'sentry', scheme: 'hmac-sha256', secret: '${secret:relay-sentry}', maxBytes: 4096 },
    { source: 'gitlab', scheme: 'token', secret: '${secret:relay-gitlab}', maxBytes: 4096, projects: { 'payments/billing': 'billing' } },
    { source: 'jira', scheme: 'hmac-sha256', secret: '${secret:relay-jira}', maxBytes: 4096 },
  ],
  consumers: [{ consumer: 'team-core', token: '${secret:relay-core}' }, { consumer: device, token: '${secret:relay-device}' }],
};
const issue = {
  id: '241', shortId: 'PAY-241', title: 'Повторная оплата', level: 'error', status: 'unresolved', project: { slug: 'billing' },
  firstSeen: '2026-12-19T08:00:00Z', lastSeen: '2026-12-19T08:30:00Z', culprit: 'charge', permalink: 'https://sentry.example/issues/241/',
};

let root: string;
let queue: RelayQueue;
let relay: Relay | undefined;
const logs: string[] = [];

function writeSecrets(folder: string, mode = 0o400) {
  mkdirSync(folder, { recursive: true });
  for (const [name, value] of Object.entries(secrets)) {
    writeFileSync(join(folder, name), value + '\n');
    chmodSync(join(folder, name), mode);
  }
}
async function start(overrides: Partial<RelayConfig> = {}) {
  relay = await startRelay({
    config: { ...config, ...overrides }, queue, secrets: fileSecrets(join(root, 'secrets')),
    logger: { log: (level, event, msg, context) => logs.push(JSON.stringify({ level, event, msg, context })) },
    // Fixtures are dated 19 December 2026; the clock keeps them inside the retention period.
    now: () => Date.parse('2026-12-19T09:00:00Z'),
  });
  return relay;
}
const url = (path: string) => 'http://127.0.0.1:' + relay!.port + path;
function sentry(body: unknown, secret = secrets['relay-sentry'], resource = 'issue') {
  const raw = JSON.stringify(body);
  return fetch(url('/hooks/sentry'), { method: 'POST', body: raw, headers: {
    'content-type': 'application/json', 'sentry-hook-resource': resource,
    'sentry-hook-signature': createHmac('sha256', secret).update(raw).digest('hex'),
  } });
}
function gitlab(event: string, body: unknown, token = secrets['relay-gitlab']) {
  return fetch(url('/hooks/gitlab'), { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-gitlab-event': event, 'x-gitlab-token': token } });
}
function jira(body: unknown) {
  const raw = JSON.stringify(body);
  return fetch(url('/hooks/jira'), { method: 'POST', body: raw, headers: {
    'content-type': 'application/json; charset=utf-8', 'x-hub-signature': 'sha256=' + createHmac('sha256', secrets['relay-jira']).update(raw).digest('hex'),
  } });
}
function api(path: string, body: unknown, token = secrets['relay-core']) {
  return fetch(url(path), { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } });
}
const read = async (response: Response) => relayPage.parse(await response.json());
const pull = (body: Partial<{ consumer: string; after: number; limit: number; waitSeconds: number }> = {}, token?: string) =>
  api('/v1/pull', { protocol: teamProtocolVersion, consumer: 'team-core', after: 0, limit: 10, waitSeconds: 0, ...body }, token);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flow-relay-app-'));
  writeSecrets(join(root, 'secrets'));
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: migrations, consumers: ['team-core', device] });
  logs.length = 0;
});
afterEach(async () => {
  await relay?.close();
  relay = undefined;
  queue.close();
  rmSync(root, { recursive: true, force: true });
});

it('stores a signed Sentry issue once and rejects a wrong signature', async () => {
  await start();
  const hook = { action: 'created', data: { issue } };
  expect((await sentry(hook, 'wrong-secret')).status).toBe(401);
  expect(queue.latest()).toBe(0);
  expect(await (await sentry(hook)).json()).toEqual({ status: 'stored' });
  expect(await (await sentry(hook)).json()).toEqual({ status: 'duplicate' });
  expect(await (await sentry(hook, undefined, 'event_alert')).json()).toEqual({ status: 'ignored' });
  const page = await read(await pull());
  expect(page.events).toHaveLength(1);
  expect(page.events[0]!.event).toMatchObject({ source: 'sentry', eventType: 'issue.created', externalId: '241', project: 'billing', state: 'unresolved' });
  expect(logs.join('\n')).not.toContain('Повторная оплата');
  expect(logs.join('\n')).not.toContain(secrets['relay-sentry']);
});

it('maps GitLab merge request notes, reviews and pipelines and checks the shared token', async () => {
  await start();
  const base = { user: { username: 'reviewer' }, project: { path_with_namespace: 'payments/billing' } };
  const note = { ...base, object_attributes: { id: 901, note: 'Проверьте кэш, см. https://wiki.example/x', noteable_type: 'MergeRequest', created_at: '2026-12-19 08:00:00 UTC' }, merge_request: { iid: 17 } };
  expect((await gitlab('Note Hook', note, 'wrong')).status).toBe(401);
  expect(await (await gitlab('Note Hook', note)).json()).toEqual({ status: 'stored' });
  expect(await (await gitlab('Note Hook', { ...note, object_attributes: { ...note.object_attributes, noteable_type: 'Issue' } })).json()).toEqual({ status: 'ignored' });
  expect(await (await gitlab('Merge Request Hook', { ...base, object_attributes: { id: 5, iid: 17, action: 'approved', updated_at: '2026-12-19 09:00:00 +0300' } })).json()).toEqual({ status: 'stored' });
  expect(await (await gitlab('Pipeline Hook', { ...base, object_attributes: { id: 77, status: 'failed', created_at: '2026-12-19T08:10:00Z', finished_at: '2026-12-19T08:20:00Z' }, merge_request: { iid: 17 } })).json()).toEqual({ status: 'stored' });
  expect(await (await gitlab('Push Hook', base)).json()).toEqual({ status: 'ignored' });
  // Same short name in another group: not routed into our project.
  expect(await (await gitlab('Note Hook', { ...note, project: { path_with_namespace: 'other/billing' } })).json()).toEqual({ status: 'ignored' });
  const events = (await read(await pull())).events.map(item => item.event);
  expect(events).toMatchObject([
    { source: 'gitlab', eventType: 'mr.comment', externalId: 'mr-17', title: 'Новый комментарий в MR', change: { actor: 'reviewer', commentId: 'note-901' } },
    { eventType: 'mr.review', state: 'approved', time: '2026-12-19T06:00:00.000Z' },
    { eventType: 'pipeline.status', state: 'failed' },
  ]);
});

it('maps signed Jira status, assignee and comment changes', async () => {
  await start();
  const issueRef = { key: 'PAY-241', fields: { project: { key: 'BILLING' } } };
  expect(await (await jira({ webhookEvent: 'jira:issue_updated', timestamp: 1797670000000, user: { accountId: '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077' }, issue: issueRef,
    changelog: { id: '10001', items: [{ field: 'status', toString: 'In Progress' }, { field: 'assignee', to: 'acc-2' }, { field: 'labels', toString: 'x' }] } })).json()).toEqual({ status: 'stored' });
  expect(await (await jira({ webhookEvent: 'comment_created', timestamp: 1797670001000, issue: issueRef, comment: { id: '5', body: 'Готово к проверке', author: { accountId: 'acc-2' } } })).json()).toEqual({ status: 'stored' });
  expect(await (await jira({ webhookEvent: 'jira:issue_deleted' })).json()).toEqual({ status: 'ignored' });
  const events = (await read(await pull())).events.map(item => item.event);
  expect(events).toMatchObject([
    { source: 'jira', project: 'billing', externalId: 'PAY-241', eventType: 'issue.status', state: 'In-Progress', change: { actor: '557058-f58131cb-b67d-43c7-b30d-6b58d40bd077' } },
    { eventType: 'issue.assignee', state: 'acc-2' },
    { eventType: 'issue.comment', title: 'Готово к проверке' },
  ]);
});

it('requires the Jira signature prefix and ignores bodies older than the retention period', async () => {
  await start();
  const raw = JSON.stringify({ webhookEvent: 'comment_created', timestamp: 1797670001000, issue: { key: 'PAY-1', fields: { project: { key: 'BILLING' } } }, comment: { id: '6', body: 'x', author: { accountId: 'a' } } });
  const bare = createHmac('sha256', secrets['relay-jira']).update(raw).digest('hex');
  expect((await fetch(url('/hooks/jira'), { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-hub-signature': bare } })).status).toBe(401);
  const old = { ...issue, firstSeen: '2026-10-01T08:00:00Z', lastSeen: '2026-10-01T08:30:00Z' };
  expect(await (await sentry({ action: 'created', data: { issue: old } })).json()).toEqual({ status: 'ignored' });
  expect(queue.latest()).toBe(0);
});

it('authenticates consumers, keeps cursors apart and refuses cursors beyond the queue', async () => {
  await start();
  await sentry({ action: 'created', data: { issue } });
  expect((await pull({}, 'x'.repeat(40))).status).toBe(401);
  expect((await pull({ consumer: device })).status).toBe(403);
  expect((await pull({ after: 5 })).status).toBe(409);
  expect((await api('/v1/ack', { protocol: teamProtocolVersion, consumer: 'team-core', through: 2 })).status).toBe(409);
  expect(await (await api('/v1/ack', { protocol: teamProtocolVersion, consumer: 'team-core', through: 1 })).json()).toEqual({ protocol: 1, acked: 1 });
  expect((await read(await pull())).events).toHaveLength(0);
  expect((await read(await pull({ consumer: device }, secrets['relay-device']))).events).toHaveLength(1);
  expect((await fetch(url('/v1/pull?x=1'), { method: 'POST' })).status).toBe(400);
  expect((await fetch(url('/v1/health'))).status).toBe(200);
});

it('wakes a long poll when an event arrives and resumes unacknowledged events after a restart', async () => {
  await start();
  const started = Date.now();
  const waiting = pull({ waitSeconds: 10 });
  await new Promise(resolve => setTimeout(resolve, 100));
  await sentry({ action: 'created', data: { issue } });
  const page = await read(await waiting);
  expect(page.events).toHaveLength(1);
  expect(Date.now() - started).toBeLessThan(5000);
  await relay!.close();
  queue.close();
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: migrations, consumers: ['team-core', device] });
  await start();
  expect(await (await sentry({ action: 'created', data: { issue } })).json()).toEqual({ status: 'duplicate' });
  expect((await read(await pull())).events.map(item => item.sequence)).toEqual([1]);
});

it('limits body size, content type, unknown sources, concurrent polls and the signed hook rate', async () => {
  await start({ hooksPerMinute: 2 });
  // Unsigned noise does not use up the quota of the real sender.
  for (let i = 0; i < 5; i++) expect((await sentry({ action: 'created', data: { issue } }, 'forged')).status).toBe(401);
  expect(logs.filter(line => line.includes('relay.hook.rejected'))).toHaveLength(1);
  const polls = [pull({ waitSeconds: 2 }), pull({ waitSeconds: 2 })];
  await new Promise(resolve => setTimeout(resolve, 100));
  expect((await pull({ waitSeconds: 2 })).status).toBe(429);
  await Promise.all(polls);
  const big = { action: 'created', data: { issue: { ...issue, title: 'x'.repeat(5000) } } };
  expect((await sentry(big)).status).toBe(413);
  expect((await fetch(url('/hooks/sentry'), { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  expect((await fetch(url('/hooks/bitbucket'), { method: 'POST' })).status).toBe(404);
  expect((await sentry({ action: 'created', data: { issue } })).status).toBe(202);
  expect((await sentry({ action: 'created', data: { issue } })).status).toBe(202);
  expect((await sentry({ action: 'created', data: { issue } })).status).toBe(429);
  expect(queue.latest()).toBe(1);
  // Another project has its own quota (S5-14).
  const other = { ...issue, id: '242', shortId: 'CHK-242', project: { slug: 'checkout' } };
  expect((await sentry({ action: 'created', data: { issue: other } })).status).toBe(202);
  expect(queue.latest()).toBe(2);
  expect(logs.filter(line => line.includes('relay.hook.limited'))).toHaveLength(1);
});

it('refuses to start with a secret readable by others or a short source key', async () => {
  chmodSync(join(root, 'secrets', 'relay-core'), 0o644);
  await expect(start()).rejects.toThrow('Unsafe secret file');
  chmodSync(join(root, 'secrets', 'relay-core'), 0o400);
  chmodSync(join(root, 'secrets', 'relay-sentry'), 0o600);
  writeFileSync(join(root, 'secrets', 'relay-sentry'), 'short');
  await expect(start()).rejects.toThrow('Source secret is too short');
});

it('runs from the environment and keeps secrets and event text out of its logs', async () => {
  const home = join(root, 'home');
  mkdirSync(join(home, 'state'), { recursive: true });
  writeFileSync(join(root, 'relay.json'), JSON.stringify(config));
  const running = await main({ FLOW_HOME: home, FLOW_RELAY_CONFIG: join(root, 'relay.json'), FLOW_SECRETS: join(root, 'secrets'), FLOW_MIGRATIONS: migrations });
  try {
    relay = { port: running.port, close: async () => {} };
    const hour = Date.now() - 3_600_000;
    const fresh = { ...issue, firstSeen: new Date(hour).toISOString(), lastSeen: new Date(hour + 60_000).toISOString() };
    expect((await sentry({ action: 'created', data: { issue: fresh } })).status).toBe(202);
    expect((await sentry({ action: 'created', data: { issue: fresh } }, 'forged')).status).toBe(401);
  } finally { await running.stop(); relay = undefined; }
  expect(statSync(join(home, 'state', 'relay.db')).size).toBeGreaterThan(0);
  const written = readdirSync(join(home, 'logs'), { recursive: true }).map(String)
    .filter(file => file.endsWith('.jsonl')).map(file => readFileSync(join(home, 'logs', file), 'utf8')).join('\n');
  expect(written).toContain('relay.hook.stored');
  for (const value of [...Object.values(secrets), 'Повторная оплата']) expect(written).not.toContain(value);
});

it('does not log a client that hangs up mid-body as a relay failure (S5-14)', async () => {
  await start();
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => {
    const socket = connect(relay!.port, '127.0.0.1', () => {
      socket.write('POST /hooks/sentry HTTP/1.1\r\nHost: relay\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":');
      setTimeout(() => { socket.destroy(); setTimeout(resolve, 50); }, 50);
    });
  });
  // The relay still answers, and its log has no failure for the five clients that left.
  expect((await sentry(issue)).status).toBe(202);
  expect(logs.filter(line => line.includes('relay.failed'))).toEqual([]);
});

it('lets the brokering team core pull and acknowledge for devices, each from its own cursor at the end (S5-15)', async () => {
  queue.close();
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: migrations, consumers: ['team-core', device], brokered: true });
  await start({ consumers: [{ consumer: 'team-core', token: '${secret:relay-core}', broker: true }, { consumer: device, token: '${secret:relay-device}' }] });
  await sentry({ action: 'created', data: { issue } });
  const laptop = 'device-22222222-3333-4444-8555-666666666666';
  // A new device starts at the end of the queue: history never reaches personal processes.
  expect((await read(await pull({ consumer: laptop }))).events).toEqual([]);
  await sentry({ action: 'created', data: { issue: { ...issue, id: '242', shortId: 'PAY-242' } } });
  const page = await read(await pull({ consumer: laptop }));
  expect(page.events.map(item => item.sequence)).toEqual([2]);
  expect((await api('/v1/ack', { protocol: teamProtocolVersion, consumer: laptop, through: 2 })).status).toBe(200);
  expect((await read(await pull({ consumer: laptop }))).events).toEqual([]);
  // The core's own cursor is untouched; a device token cannot act for another device or the core.
  expect((await read(await pull())).events).toHaveLength(2);
  expect((await pull({ consumer: laptop }, secrets['relay-device'])).status).toBe(403);
  expect((await pull({ consumer: 'team-core' }, secrets['relay-device'])).status).toBe(403);
  // The device cursor survives a restart of the relay.
  await relay!.close();
  queue.close();
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: migrations, consumers: ['team-core', device], brokered: true });
  expect(queue.acknowledged(laptop)).toBe(2);
  queue.close();
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: migrations, consumers: ['team-core', device] });
  expect(() => queue.acknowledged(laptop)).toThrow('Unknown relay consumer');
  relay = undefined;
});

it('refuses a broker other than the team core', () => {
  expect(() => relayConfigSchema.parse({ ...config, consumers: [{ consumer: device, token: '${secret:relay-device}', broker: true }] })).toThrow();
});
