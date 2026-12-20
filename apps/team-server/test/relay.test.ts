import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openTeamStore, type TeamStore } from '@flow/db';
import { summaryGraph, teamProtocolVersion, type RelayEvent, type TeamServerConfig, type WorkflowTrigger } from '@flow/shared';
import { dueSlot, eventSummary, publications, startTeamServer, StepError, teamTriggers, type RelayClient, type TeamServer } from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
let root: string;
let store: TeamStore;
let clock: number;
let server: TeamServer | undefined;
const logs: string[] = [];
const logger = { log: (_level: string, event: string) => { logs.push(event); } };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-relay-'));
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  clock = Date.parse('2026-12-19T08:00:00Z');
  store = openTeamStore(join(root, 'state', 'team.db'), { migrationsFolder: migrations, now: () => clock });
  logs.length = 0;
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function apply(id: string, trigger: WorkflowTrigger, project = 'billing') {
  const user = { id: store.userId('Анна'), name: 'Анна' };
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const graph = { ...summaryGraph(id, project, project), deployment: 'team' as const, trigger };
  store.savePublication({ version: { revision: 1, digest: 'a'.repeat(64), graph }, card: { id: randomUUID(), digest: 'b'.repeat(64) },
    action: 'publish', stage: 'applied', engineId: 'n8n-' + id, deviceId: device.id, owner: user.id });
  return device;
}
const sentry = { kind: 'event', source: 'sentry', event: 'issue.created' } as const;
function relayEvent(sequence: number, project = 'billing'): RelayEvent {
  return { sequence, id: randomUUID(), receivedAt: new Date(clock).toISOString(), event: {
    source: 'sentry', eventType: 'issue.created', externalId: String(sequence), fingerprint: 'f'.repeat(64),
    key: 'k' + sequence, project, title: 'Ошибка оплаты ' + sequence, time: new Date(clock).toISOString() } };
}
/** Stands for runs.dispatch: records the run as the core does, so a started key is not started again. */
function dispatcher(fail?: () => Error | undefined) {
  const started: { workflowId: string; input?: string }[] = [];
  const dispatch = async (workflowId: string, start: { runId: string; input?: string }) => {
    const error = fail?.();
    if (error && !(error instanceof StepError && error.status === 404)) {
      store.addRun({ runId: start.runId, workflowId, revision: 1, engineId: 'n8n-' + workflowId, input: start.input });
      store.failRun(start.runId);
    }
    if (error) throw error;
    store.addRun({ runId: start.runId, workflowId, revision: 1, engineId: 'n8n-' + workflowId, input: start.input });
    store.bindRun(start.runId, String(started.length + 1));
    started.push({ workflowId, input: start.input });
  };
  return { started, dispatch };
}

it('starts each matching team workflow once per relay event and retries only what may still succeed', async () => {
  apply('team-errors', sentry);
  apply('team-other', sentry, 'shop');
  apply('team-manual', { kind: 'manual' });
  let failure: Error | undefined = new Error('n8n busy');
  const { started, dispatch } = dispatcher(() => failure);
  const triggers = teamTriggers({ store, logger, dispatch });
  const item = relayEvent(1);
  expect(await triggers.route(item)).toBe(false);
  expect(started).toEqual([]);
  failure = undefined;
  expect(await triggers.route(item)).toBe(true);
  expect(await triggers.route(item)).toBe(true);
  expect(started).toEqual([{ workflowId: 'team-errors', input: 'sentry · issue.created · billing · Ошибка оплаты 1' }]);
  // A copy that went away cannot start later: the event is done with.
  failure = new StepError(404, 'No applied copy');
  expect(await triggers.route(relayEvent(2))).toBe(true);
  expect(started).toHaveLength(1);
  expect(eventSummary({ ...item.event, title: 'Смотри https://evil.example/x' })).toBe('sentry · issue.created · billing');
});

it('gives up a start that keeps failing and skips a publication that no longer reads, without stopping the others', async () => {
  apply('team-errors', sentry);
  apply('team-broken', sentry);
  const { started, dispatch } = dispatcher();
  const failing = async (workflowId: string, start: { runId: string; input?: string }) => {
    if (workflowId === 'team-broken') throw new Error('n8n refuses');
    return dispatch(workflowId, start);
  };
  const triggers = teamTriggers({ store, logger, dispatch: failing });
  const item = relayEvent(5);
  for (let i = 0; i < 4; i++) expect(await triggers.route(item)).toBe(false);
  // The fifth failure drops the start of the broken process: the page may be acknowledged.
  expect(await triggers.route(item)).toBe(true);
  expect(logs).toContain('team.trigger.dropped');
  expect(started.map(run => run.workflowId)).toEqual(['team-errors']);
  // A stored graph that no longer passes the schema is skipped with a warning, the rest still run.
  const publication = store.publication;
  store.publication = (id: string) => { if (id === 'team-broken') throw new Error('Invalid graph'); return publication(id); };
  expect(await triggers.route(relayEvent(6))).toBe(true);
  expect(logs.filter(event => event === 'team.trigger.unreadable')).toHaveLength(1);
  expect(started.map(run => run.workflowId)).toEqual(['team-errors', 'team-errors']);
  store.publication = publication;
});

it('acknowledges a relay page only after its events started, and a page pulled again starts nothing twice', async () => {
  apply('team-errors', sentry);
  const { started, dispatch } = dispatcher();
  // The relay hands the same page out again, as after a lost acknowledgement.
  const first = [relayEvent(1), relayEvent(2)];
  const pages = [first, first];
  const acks: number[] = [];
  const pulls: string[] = [];
  let release!: () => void;
  const drained = new Promise<void>(resolve => { release = resolve; });
  const relay: RelayClient = {
    async pull(consumer) {
      pulls.push(consumer);
      const events = pages.shift();
      if (!events) { release(); await new Promise(resolve => setTimeout(resolve, 20)); return { status: 200, page: { events: [], next: 2, more: false } }; }
      return { status: 200, page: { events, next: events.at(-1)!.sequence, more: false } };
    },
    async ack(_consumer, through) { acks.push(through); return { status: 200 }; },
  };
  const triggers = teamTriggers({ store, logger, relay, dispatch, wait: async () => undefined });
  triggers.start();
  await drained;
  await triggers.close();
  expect(pulls.every(consumer => consumer === 'team-core')).toBe(true);
  expect(started.map(item => item.input)).toEqual(['sentry · issue.created · billing · Ошибка оплаты 1', 'sentry · issue.created · billing · Ошибка оплаты 2']);
  expect(acks).toEqual([2, 2]);
});

it('fires the latest due schedule slot once, skips a late one without catch-up and catches up within a day with it', async () => {
  apply('team-morning', { kind: 'schedule', cron: '0 9 * * *', timeZone: 'UTC', catchUp: false });
  const { started, dispatch } = dispatcher();
  const triggers = teamTriggers({ store, logger, dispatch, now: () => clock });
  clock = Date.parse('2026-12-19T08:59:30Z');
  await triggers.tick();
  expect(started).toEqual([]);
  clock = Date.parse('2026-12-19T09:00:20Z');
  await triggers.tick();
  await triggers.tick();
  expect(started).toEqual([{ workflowId: 'team-morning', input: 'Запуск по расписанию' }]);
  expect(logs).toContain('team.trigger.schedule');
  // The core was down at 09:00 the next day and is back at 09:05: without catch-up the slot is gone.
  clock = Date.parse('2026-12-20T09:05:00Z');
  await triggers.tick();
  expect(started).toHaveLength(1);
  expect(dueSlot({ kind: 'schedule', cron: '0 9 * * *', timeZone: 'UTC', catchUp: true }, clock - 86_400_000, clock)?.toISOString())
    .toBe('2026-12-20T09:00:00.000Z');
  // A slot before the copy was applied never fires.
  expect(dueSlot({ kind: 'schedule', cron: '0 9 * * *', timeZone: 'UTC', catchUp: true }, Date.parse('2026-12-20T09:01:00Z'), clock)).toBeUndefined();
});

it('brokers relay pulls for an enrolled device as device-<id> and gives a revoked device nothing (S5-15)', async () => {
  const config: TeamServerConfig = { listen: { host: '127.0.0.1', port: 0 }, tls: null,
    n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n-api}' }, enrollmentHours: 24 };
  const asked: string[] = [];
  let refuse = 0;
  const hooks: { during?: () => void } = {};
  const relay: RelayClient = {
    async pull(consumer, after, limit, wait) {
      asked.push([consumer, after, limit, wait].join(' '));
      hooks.during?.();
      if (refuse) return { status: refuse };
      return { status: 200, page: { events: [relayEvent(3)], next: 3, more: false } };
    },
    async ack(consumer, through) { asked.push(consumer + ' ack ' + through); return { status: 200 }; },
  };
  const start = (withRelay: boolean) => startTeamServer({ config, store, logger, version: '0.1.0', ...(withRelay ? { relay } : {}),
    publications: publications({ store, engine: { install: async () => { throw new Error('unused'); }, active: async () => true,
      activate: async () => undefined, clear: async () => undefined }, home: root }) });
  server = await start(true);
  const code = store.issueCode({ id: store.userId('Анна'), name: 'Анна' }, 24);
  const enrolled = await (await fetch('http://127.0.0.1:' + server.port + '/v1/enroll', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: teamProtocolVersion, code, device: 'Mac', platform: 'darwin', appVersion: '0.5.0' }) })).json() as { token: string; deviceId: string };
  const post = (path: string, body: unknown, token = enrolled.token) => fetch('http://127.0.0.1:' + server!.port + path, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  const pull = { protocol: teamProtocolVersion, after: 0, limit: 50, waitSeconds: 0 };
  const page = await post('/v1/relay/pull', pull);
  expect(page.status).toBe(200);
  expect((await page.json() as { next: number }).next).toBe(3);
  expect(await (await post('/v1/relay/ack', { protocol: teamProtocolVersion, through: 3 })).json()).toEqual({ acked: 3 });
  expect(asked).toEqual(['device-' + enrolled.deviceId + ' 0 50 0', 'device-' + enrolled.deviceId + ' ack 3']);
  // A consumer cannot be named by the desktop, and a malformed request never reaches the relay.
  expect((await post('/v1/relay/pull', { ...pull, consumer: 'team-core' })).status).toBe(400);
  expect((await post('/v1/relay/pull', pull, 'flt_' + 'x'.repeat(43))).status).toBe(401);
  // The relay's refusal of the core is not the device's: it becomes "try later".
  refuse = 403;
  expect((await post('/v1/relay/pull', pull)).status).toBe(503);
  refuse = 409;
  expect((await post('/v1/relay/pull', pull)).status).toBe(409);
  refuse = 0;
  hooks.during = () => { store.revoke(enrolled.deviceId); };
  expect((await post('/v1/relay/pull', pull)).status).toBe(401);
  await server.close();
  server = await start(false);
  const other = store.issueCode({ id: store.userId('Борис'), name: 'Борис' }, 24);
  const second = await (await fetch('http://127.0.0.1:' + server.port + '/v1/enroll', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: teamProtocolVersion, code: other, device: 'Mac', platform: 'darwin', appVersion: '0.5.0' }) })).json() as { token: string };
  expect((await post('/v1/relay/pull', pull, second.token)).status).toBe(404);
});
