import { createHmac } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openRelayQueue, openStorage, type RelayQueue, type Storage } from '@flow/db';
import { relayRequest } from '@flow/integrations';
import { createRedactor } from '@flow/logging';
import { fileSecrets, startRelay, type Relay } from '@flow/relay';
import type { RelayConfig, RelayWorkerRequest, RelayWorkerResponse, RoutedEvent } from '@flow/shared';
import { commandReview } from './command-review';
import { relaySource } from './relay-source';
import { eventRouting } from './routing';
import { workflowCatalog } from './workflow-catalog';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations');
const device = 'device-11111111-2222-4333-8444-555555555555';
const secrets = { 'relay-sentry': 'sentry-client-secret-'.padEnd(40, 's'), 'relay-device': 'device-token-'.padEnd(40, 'd') };
const config: RelayConfig = {
  listen: { host: '127.0.0.1', port: 0 }, tls: null, retentionDays: 14, hooksPerMinute: 60,
  sources: [{ source: 'sentry', scheme: 'hmac-sha256', secret: '${secret:relay-sentry}', maxBytes: 4096 }],
  consumers: [{ consumer: device, token: '${secret:relay-device}' }],
};
const issue = {
  id: '241', shortId: 'PAY-241', title: 'Повторная оплата', level: 'error', status: 'unresolved', project: { slug: 'billing' },
  firstSeen: '2026-12-19T08:00:00Z', lastSeen: '2026-12-19T08:30:00Z', culprit: 'charge', permalink: 'https://sentry.example/issues/241/',
};

let root: string;
let db: Storage;
let queue: RelayQueue;
let relay: Relay;
let router: ReturnType<typeof eventRouting>;
const logged: string[] = [];
const logs = { log: (_level: string, event: string) => { logged.push(event); } };
const quick = (_ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 5);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function bootCore() {
  db = await openStorage(root, { mode: 'replay', migrationsFolder: migrations });
  const redactor = createRedactor();
  const catalog = workflowCatalog(root, db.graphs, redactor);
  router = eventRouting({ db, live: false, commands: commandReview(db, catalog, vi.fn(), vi.fn()), catalog, redactor,
    queue: { enqueue: db.runs.enqueue },
    deploy: { state: () => 'ready', enqueue: (workflow, version, input, priority, origin) => db.runs.enqueue(workflow, input!, priority, version, origin) },
    notify: vi.fn(), builtinReady: () => true });
}
async function bootRelay() {
  relay = await startRelay({ config, queue, secrets: fileSecrets(join(root, 'secrets')), logger: { log() {} },
    now: () => Date.parse('2026-12-19T09:00:00Z') });
}
function hook(body: unknown) {
  const raw = JSON.stringify(body);
  return fetch('http://127.0.0.1:' + relay.port + '/hooks/sentry', { method: 'POST', body: raw, headers: {
    'content-type': 'application/json', 'sentry-hook-resource': 'issue',
    'sentry-hook-signature': createHmac('sha256', secrets['relay-sentry']).update(raw).digest('hex'),
  } });
}
function source(transport: (request: RelayWorkerRequest) => Promise<RelayWorkerResponse | undefined> = relayRequest,
  accept: (event: RoutedEvent) => unknown = event => router.accept(event)) {
  const status = vi.fn<(online: boolean) => void>();
  const target = async () => ({ endpoint: 'http://127.0.0.1:' + relay.port + '/', consumer: device, token: secrets['relay-device'] });
  return { status, source: relaySource({ target, transport, validate: event => router.validate(event), accept, logs, status, wait: quick }) };
}
const acked = () => queue.read(device, 0, 50).events.length === 0;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-relay-source-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(root, folder));
  mkdirSync(join(root, 'secrets'));
  for (const [name, value] of Object.entries(secrets)) {
    writeFileSync(join(root, 'secrets', name), value);
    chmodSync(join(root, 'secrets', name), 0o400);
  }
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder: join(migrations, 'relay'), consumers: [device] });
  await bootCore();
  await bootRelay();
  logged.length = 0;
});
afterEach(async () => {
  await relay.close();
  queue.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it('routes a relayed webhook exactly once across redelivery, an unacknowledged restart and sleep', async () => {
  // The first acknowledgement is lost, as if the app quit between routing and ack.
  let lose = true;
  const flaky = async (request: RelayWorkerRequest) => {
    if (request.type === 'relay.ack' && lose) { lose = false; return undefined; }
    return relayRequest(request);
  };
  const first = source(flaky);
  first.source.start();
  expect((await hook({ action: 'created', data: { issue } })).status).toBe(202);
  await vi.waitFor(() => expect(db.runs.list()).toHaveLength(1));
  await vi.waitFor(() => expect(logged).toContain('relay.ack.failed'));
  first.source.close();
  expect(acked()).toBe(false);
  const run = db.runs.list()[0]!;

  // Restart of the core: the unacknowledged page is delivered again and deduplicated by routing.
  db.close();
  await bootCore();
  const second = source();
  second.source.start();
  await vi.waitFor(() => expect(acked()).toBe(true));
  expect(db.runs.list()).toEqual([run]);
  expect(second.status).toHaveBeenCalledWith(true);

  // The source signs the same issue again; the relay stores it once.
  expect(await (await hook({ action: 'created', data: { issue } })).json()).toEqual({ status: 'duplicate' });
  second.source.suspend();
  expect(second.source.running()).toBe(false);
  const next = { ...issue, id: '242', shortId: 'PAY-242' };
  expect(await (await hook({ action: 'created', data: { issue: next } })).json()).toEqual({ status: 'stored' });
  second.source.resume();
  second.source.resume();
  await vi.waitFor(() => expect(db.runs.list()).toHaveLength(2));
  await vi.waitFor(() => expect(acked()).toBe(true));
  second.source.close();
  expect(db.runs.list().filter(item => item.id === run.id)).toHaveLength(1);
});

it('skips rejected events, retries a failed accept without acknowledging and restarts after a cursor reset', async () => {
  expect((await hook({ action: 'created', data: { issue } })).status).toBe(202);
  let failures = 1;
  const accepted: string[] = [];
  const failing = source(relayRequest, event => {
    if (failures-- > 0) throw new Error('Database busy');
    accepted.push(event.externalId!);
    return router.accept(event);
  });
  failing.source.start();
  await vi.waitFor(() => expect(acked()).toBe(true));
  failing.source.close();
  expect(accepted).toEqual(['241']);
  expect(db.runs.list()).toHaveLength(1);

  // An event the core refuses is acknowledged so it cannot block the queue.
  const strict = relaySource({
    target: async () => ({ endpoint: 'http://127.0.0.1:' + relay.port + '/', consumer: device, token: secrets['relay-device'] }),
    transport: relayRequest, validate: () => { throw new Error('Unsafe event'); }, accept: vi.fn(), logs, status: vi.fn(), wait: quick,
  });
  expect((await hook({ action: 'created', data: { issue: { ...issue, id: '243', shortId: 'PAY-243' } } })).status).toBe(202);
  strict.start();
  await vi.waitFor(() => expect(acked()).toBe(true));
  strict.close();
  expect(logged).toContain('relay.event.rejected');
  expect(db.runs.list()).toHaveLength(1);

  // A cursor ahead of the queue resets to the server's acknowledged position.
  const requests: RelayWorkerRequest[] = [];
  let reset = true;
  const cursor = source(async request => {
    requests.push(request);
    if (request.type === 'relay.pull' && reset) { reset = false; return { type: 'relay.error', id: request.id, reason: 'cursor' }; }
    return relayRequest(request);
  });
  expect((await hook({ action: 'created', data: { issue: { ...issue, id: '244', shortId: 'PAY-244' } } })).status).toBe(202);
  cursor.source.start();
  await vi.waitFor(() => expect(acked()).toBe(true));
  cursor.source.close();
  expect(cursor.status.mock.calls).toEqual([[false], [true]]);
  const pulls = requests.filter(item => item.type === 'relay.pull');
  expect(pulls.slice(0, 2).map(item => item.after)).toEqual([0, 0]);
  expect(db.runs.list()).toHaveLength(2);
});

it('stays idle without a subscription or with a malformed token, and reports a gap', async () => {
  const status = vi.fn();
  const transport = vi.fn<(request: RelayWorkerRequest) => Promise<RelayWorkerResponse | undefined>>();
  const idle = relaySource({ target: async () => undefined, transport, validate: vi.fn(), accept: vi.fn(), logs, status, wait: quick });
  idle.start();
  await vi.waitFor(() => expect(idle.running()).toBe(false));
  const malformed = relaySource({ target: async () => ({ endpoint: 'http://127.0.0.1:1/', consumer: device, token: 'short' }),
    transport, validate: vi.fn(), accept: vi.fn(), logs, status, wait: quick });
  malformed.start();
  await vi.waitFor(() => expect(malformed.running()).toBe(false));
  // TODO(open-question-8): an HTTPS team server is refused until its address is allowed.
  const remote = relaySource({ target: async () => ({ endpoint: 'https://relay.example/', consumer: device, token: secrets['relay-device'] }),
    transport, validate: vi.fn(), accept: vi.fn(), logs, status, wait: quick });
  remote.start();
  await vi.waitFor(() => expect(remote.running()).toBe(false));
  expect(transport).not.toHaveBeenCalled();
  expect(status.mock.calls).toEqual([[false], [false]]);
  expect(logged.filter(item => item === 'relay.target.invalid')).toHaveLength(2);

  let pages = 0;
  // Like a long poll, each empty answer takes a moment so the loop yields to timers.
  const gap = source(async (request): Promise<RelayWorkerResponse> => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return request.type === 'relay.pull'
      ? { type: 'relay.page', id: request.id, page: { events: [], next: 0, more: false, ...(pages++ === 0 ? { gap: true as const } : {}) } }
      : { type: 'relay.acked', id: request.id, acked: 0 };
  });
  gap.source.start();
  await vi.waitFor(() => expect(logged).toContain('relay.gap'));
  gap.source.close();
});
