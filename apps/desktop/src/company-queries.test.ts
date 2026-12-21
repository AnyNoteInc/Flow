import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { companyQueryWorker, recordedObservability } from '@flow/integrations';
import type { ToolContext } from '@flow/mcp';
import { defaultObservabilityLimits as limits, type ServiceConnection } from '@flow/shared';
import { companyQueries, type CompanyQueries } from './company-queries';
import type { CompanyWorker } from './company-sources';
import { observabilityTools } from './observability-tools';

// S6-17.6: the tools of agents over the real process protocol, storage and clients; the three systems are recorded.
const logs = { kind: 'elasticsearch', name: 'logs', origin: 'https://logs.corp.test/', indices: ['logs-checkout*'], limits,
  auth: { scheme: 'apiKey', key: '${secret:company.logs.key}' } } as Extract<ServiceConnection, { kind: 'elasticsearch' }>;
const grafana = { kind: 'grafana', name: 'metrics', origin: 'https://grafana.corp.test/', datasources: ['prom-main'], limits, token: '${secret:company.metrics.token}' } as ServiceConnection;
const jaeger = { kind: 'jaeger', name: 'traces', origin: 'https://jaeger.corp.test/', services: ['checkout'], limits } as ServiceConnection;
const window = { from: '2026-12-18T06:50:00Z', to: '2026-12-18T07:10:00Z' };
const search = { connection: 'logs', query: 'PaymentTimeoutException', ...window };

let home: string, db: Storage, queries: CompanyQueries, forks: number, killed: number, headers: string[], hold: Promise<void> | undefined;
const log = vi.fn();
let script: ((message: unknown, reply: (value: unknown) => void) => boolean) | undefined;
const vault = { resolve: async (ref: unknown, allowed: ReadonlySet<string>) => {
  if (!allowed.has(String(ref).slice(9, -1))) throw new Error('forbidden');
  return 'c2VjcmV0OmtleQ==';
} };
function fork(): CompanyWorker {
  forks++;
  let alive = true, receive: (event: { data: unknown }) => void = () => undefined, exit = () => undefined as void;
  const listeners: Array<(message: unknown) => void> = [];
  const reply = (value: unknown) => setImmediate(() => { if (alive) for (const listener of listeners) listener(structuredClone(value)); });
  companyQueryWorker({ postMessage: reply, on: (_event, listener) => { receive = listener; } }, { guard: false,
    transport: (connection, authorization) => { const { transport } = recordedObservability(); return async request => { if (connection.kind !== 'jaeger') headers.push(await authorization()); await hold; return transport(request); }; } });
  return { postMessage: message => setImmediate(() => { if (alive && !script?.(message, reply)) receive({ data: structuredClone(message) }); }),
    on: (_event, listener) => { listeners.push(listener); }, once: (_event, done) => { exit = done; }, kill() { alive = false; killed++; exit(); } };
}
const call = (name: string, args: object, signal = new AbortController().signal) => {
  const tool = observabilityTools(queries)[name as 'logs_search']!;
  return tool.run(tool.parse(args as Record<string, unknown>), { signal, check() { signal.throwIfAborted(); } } as unknown as ToolContext) as Promise<Record<string, unknown>>;
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-queries-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  for (const connection of [logs, grafana, jaeger]) db.companyConnections.save(connection, null);
  forks = 0; killed = 0; headers = []; hold = undefined; script = undefined; log.mockClear();
  queries = companyQueries({ db, vault, logs: { log }, fork, graceMs: 200 });
});
afterEach(() => { queries.close(); db.close(); rmSync(home, { recursive: true, force: true }); });

it('starts no process until an agent asks, and reads with the key from the keychain', async () => {
  expect(forks).toBe(0);
  const found = await call('logs_search', search);
  expect(found).toMatchObject({ connection: 'logs', items: expect.arrayContaining([expect.objectContaining({ service: 'checkout' })]) });
  expect(await call('trace_get', { connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' })).toMatchObject({ connection: 'traces' });
  expect(await call('metrics_dashboards', { connection: 'metrics', uid: 'checkout' })).toMatchObject({ panels: expect.any(Array) });
  expect(forks).toBe(1);
  expect(headers[0]).toBe('ApiKey c2VjcmV0OmtleQ==');
  expect(headers.at(-1)).toBe('Bearer c2VjcmV0OmtleQ==');
  expect(JSON.stringify([found, log.mock.calls])).not.toContain('c2VjcmV0');
});

it('tells the agent which connections and names there are', async () => {
  expect(await call('logs_search', { ...search, connection: 'unknown' })).toEqual({ error: 'connection', available: [{ name: 'logs', indices: ['logs-checkout*'] }] });
  expect(await call('logs_search', { ...search, index: 'audit' })).toEqual({ error: 'permissions', available: [{ name: 'logs', indices: ['logs-checkout*'] }] });
});

it('starts over with the changed connection and forgets a removed one', async () => {
  await call('logs_search', search);
  const next = { ...logs, indices: ['logs-pay*'] };
  queries.changed(logs, db.companyConnections.save(next, 1).connection);
  expect(killed).toBe(1);
  expect(await call('logs_search', { ...search, index: 'logs-checkout*' })).toMatchObject({ error: 'permissions' });
  expect(forks).toBe(2);
  db.companyConnections.remove('logs', 2);
  queries.changed(next, undefined);
  expect(await call('logs_search', search)).toEqual({ error: 'connection', available: [] });
  // Polling connections belong to the other process.
  await call('metrics_dashboards', { connection: 'metrics' });
  queries.changed({ kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.test/', projects: ['a/b'], token: '${secret:company.gitlab.token}' } as ServiceConnection, undefined);
  expect(killed).toBe(2);
});

it('answers «unreachable» when the process dies or hangs, and works again afterwards', async () => {
  script = message => (message as { type: string }).type === 'company.query';
  const short = { ...logs, limits: { ...limits, timeoutSeconds: 1 } };
  db.companyConnections.save(short, 1);
  const lost = call('logs_search', search);
  await new Promise(resolve => setTimeout(resolve, 20));
  queries.stop();
  expect(await lost).toEqual({ error: 'unreachable' });
  expect(await call('logs_search', search)).toEqual({ error: 'unreachable' });
  expect(killed).toBe(2);
  script = undefined;
  expect(await call('logs_search', search)).toHaveProperty('items');
}, 10_000);

it('drops the question of a stopped step and takes no more than four at once', async () => {
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  const stop = new AbortController();
  const stopped = call('logs_search', search, stop.signal).catch((error: Error) => error.name);
  const others = [1, 2, 3].map(() => call('logs_search', search));
  expect(await call('logs_search', search)).toEqual({ error: 'unavailable', retryAfterSeconds: 5 });
  stop.abort();
  expect(await stopped).toBe('AbortError');
  const next = call('logs_search', search);
  release();
  for (const answer of await Promise.all([...others, next])) expect(answer).toHaveProperty('items');
});

it('refuses an answer that is not the shape of the tool', async () => {
  script = (message, reply) => {
    const { type, id } = message as { type: string; id: string };
    if (type !== 'company.query') return false;
    reply({ type: 'company.answer', id, result: { ok: true, data: { total: 1, items: [{ user: 'anna' }], truncated: false } } });
    return true;
  };
  await expect(call('logs_search', search)).rejects.toThrow();
});

it('checks a connection through the same process', async () => {
  expect(await queries.check('metrics')).toMatchObject({ name: 'metrics' });
  await expect(queries.check('unknown')).rejects.toThrow('Unknown connection');
});
