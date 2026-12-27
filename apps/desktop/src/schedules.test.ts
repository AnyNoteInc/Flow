import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { summaryGraph, type ScheduleTrigger } from '@flow/shared';
import { workflowCatalog } from './workflow-catalog';
import { publicationService, revisionOf } from './publication';
import { summaryFixture, testedProfiles } from './summary';
import { firstDate, nextDates, scheduleRunner } from './schedules';

const schedule: ScheduleTrigger = { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Europe/Moscow', catchUp: true };
const id = 'morning-digest';
const fixture = summaryFixture('b'.repeat(64));
let db: Storage;
let root: string;
let now: number;
let clock: ReturnType<typeof scheduleRunner>;
let online = true;
let flaky = 0;
const failed = vi.fn(), blocked = vi.fn();

async function open() {
  db = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  clock = scheduleRunner({ db, changed: vi.fn(), blocked, failed, now: () => now,
    deploy: {
      state: () => online ? 'ready' : 'blocked', blocked: () => online ? undefined : 'rights',
      enqueue: (workflow, version, input, priority, origin) => {
        if (!origin?.canStart?.()) throw new Error('Unavailable');
        if (flaky > 0) { flaky--; throw new Error('Engine restarting'); }
        return db.runs.enqueue(workflow, input!, priority, version, origin);
      },
    },
  });
}
beforeEach(async () => {
  online = true;
  flaky = 0;
  failed.mockClear();
  blocked.mockClear();
  now = Date.parse('2026-12-18T05:50Z');
  root = mkdtempSync(join(tmpdir(), 'flow-cron-'));
  for (const dir of ['state', 'backups', 'workflows']) mkdirSync(join(root, dir));
  await open();
});
afterEach(() => { clock.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

function prepare(trigger = schedule, action: 'publish' | 'unpublish' | 'archive' = 'publish') {
  const catalog = workflowCatalog(root, db.graphs, createRedactor());
  const graph = { ...summaryGraph(id, 'billing-api', 'billing'), trigger };
  const old = catalog.get(id).draft;
  const version = revisionOf(catalog.save({ graph, expected: old ? revisionOf(old) : null }));
  if (action === 'publish') db.graphs.recordTest({ id, version, testId: randomUUID(), ok: true,
    finishedAt: new Date(now).toISOString(), executionId: '1', fixture: fixture.fixture, steps: graph.nodes.map(n => n.id),
    sent: 0, events: 3, channel: 'billing', summary: 'Результат' });
  const service = publicationService(catalog, { validate: fixture.validate, profiles: graph => testedProfiles(graph), checked: () => db.graphs.tested(id, version) }, db, vi.fn());
  const next = service.request({ id, version, action });
  const original = db.publications.get(next.id);
  return (decision: 'approve' | 'reject' = 'approve') => {
    const card = service.decide({ ...next, version: original.version, digest: original.digest, decision });
    if (card.status === 'approved') {
      const current = catalog.files.read(id, false);
      if (action === 'publish') catalog.files.write(graph, false, current?.hash ?? null);
      db.graphs.apply(id, version, action === 'publish' ? 'active' : action === 'archive' ? 'archived' : 'inactive');
      db.publications.checkpoint(card.id, 'applied');
      db.schedules.sync(card, firstDate(trigger, now));
    }
    return card;
  };
}

it('computes weekdays in the chosen zone and handles both daylight-saving transitions', () => {
  expect(nextDates(schedule, now, 2).map(time => time.toISOString()))
    .toEqual(['2026-12-18T06:00:00.000Z', '2026-12-21T06:00:00.000Z']);
  const ny = { ...schedule, timeZone: 'America/New_York' };
  expect(firstDate(ny, now)).toBe(Date.parse('2026-12-18T14:00Z'));
  const dates = (cron: string, after: string) => nextDates({ ...ny, cron }, Date.parse(after), 2).map(d => d.toISOString());
  expect(dates('30 2 * * *', '2026-03-07T23:00Z')).toEqual(['2026-03-08T07:30:00.000Z', '2026-03-09T06:30:00.000Z']);
  expect(dates('30 1 * * *', '2026-10-31T23:00Z')).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z']);
  expect(dates('30 1 * * *', '2026-11-01T06:15Z')[0]).toBe('2026-11-02T06:30:00.000Z');
  expect(dates('* * * * *', '2026-11-01T06:15Z')[0]).toBe('2026-11-01T07:00:00.000Z');
  for (const cron of ['0 0 31 2 *', '*/0 * * * *', '99 9 * * *', '* * * * * *', '0* 9 * * *', '/5 * * * *', '0 9 * * 6-3', '0 1,,5 * * *']) expect(() => firstDate({ ...schedule, cron })).toThrow();
});

it.each([true, false])('honors catch-up=%s across sleep and restart, once per deadline', async catchUp => {
  const card = prepare({ ...schedule, catchUp })();
  expect(db.publications.rights(id, card.content.version.revision)).toBe(card.content.rights);
  clock.connect();
  clock.suspend();
  now = Date.parse('2026-12-21T07:00Z');
  clock.resume();
  clock.resume();
  expect(db.runs.list()).toHaveLength(catchUp ? 1 : 0);
  clock.close(); db.close();
  now = Date.parse('2026-12-23T07:00Z');
  await open();
  clock.connect();
  clock.tick();
  expect(db.runs.list()).toHaveLength(catchUp ? 2 : 0);
  now = Date.parse('2026-12-24T06:00Z');
  clock.tick();
  expect(db.runs.list()).toHaveLength(catchUp ? 3 : 1);
  expect(failed).not.toHaveBeenCalled();
});

it('asks once per deadline about a process that waits for a new decision, and says so in the list', () => {
  prepare()();
  clock.connect();
  online = false;
  now = Date.parse('2026-12-18T06:00Z');
  clock.tick();
  now += 60_000;
  clock.tick();
  expect(blocked).toHaveBeenCalledExactlyOnceWith(id);
  expect(clock.list()[0]).toMatchObject({ available: false, blocked: 'rights' });
  online = true;
  expect(clock.list()[0]).toMatchObject({ available: true, blocked: undefined });
});

it('persists a manual pause and invalidates a proposal whose previous binding was changed', async () => {
  prepare()();
  const propose = prepare({ ...schedule, timeZone: 'UTC' });
  clock.connect();
  const { activation, workflowId, control } = clock.list()[0]!;
  clock.control({ activation, workflowId, control, enabled: false });
  expect(propose().status).toBe('expired');
  clock.close(); db.close();
  await open();
  now += 72 * 3600000;
  clock.connect();
  expect(db.runs.list()).toHaveLength(0);
  expect(() => clock.control({ activation, workflowId, control, enabled: true })).toThrow();
  clock.control({ activation, workflowId, control: control + 1, enabled: true });
  expect(clock.list()[0]?.trigger.timeZone).toBe('Europe/Moscow');
  now = Date.parse('2026-12-21T06:00Z');
  clock.tick();
  expect(db.runs.list()).toHaveLength(1);
});

it.each([true, false])('retries a deadline after a transient enqueue failure with catch-up=%s', catchUp => {
  prepare({ ...schedule, catchUp })();
  clock.connect();
  flaky = 2;
  now = Date.parse('2026-12-18T06:00Z');
  clock.tick();
  now += 15_000;
  clock.tick();
  expect(db.runs.list()).toHaveLength(0);
  now += 60_000;
  clock.tick();
  expect(db.runs.list()).toHaveLength(1);
  expect(failed).toHaveBeenCalledOnce();
  expect(db.schedules.get(id)?.nextAt).toBe(Date.parse('2026-12-21T06:00Z'));
});

it('recovers a crash before the next deadline is stored without enqueueing twice', async () => {
  prepare()();
  clock.connect();
  vi.spyOn(db.schedules, 'advance').mockImplementationOnce(() => { throw new Error('Restart'); });
  now = Date.parse('2026-12-18T06:00Z');
  clock.tick();
  expect(failed).toHaveBeenCalledOnce();
  clock.close(); db.close();
  now += 1000;
  await open();
  clock.connect();
  expect(db.runs.list()).toHaveLength(1);
  expect(db.schedules.get(id)?.nextAt).toBe(Date.parse('2026-12-21T06:00Z'));
});

it.each(['unpublish', 'archive'] as const)('does not run a rejected, blocked or retired plan after %s', action => {
  expect(prepare()('reject').status).toBe('rejected');
  expect(db.schedules.list()).toHaveLength(0);
  prepare()();
  clock.connect();
  online = false;
  now += 600000;
  clock.tick();
  expect(db.runs.list()).toHaveLength(0);
  online = true;
  prepare(schedule, action)();
  clock.tick();
  expect(db.runs.list()).toHaveLength(0);
  expect(clock.list()).toHaveLength(0);
});

it('asks for the mailbox of each process on its own when two are due at the same minute (S8-11)', async () => {
  clock.close();
  const plan = (workflowId: string) => ({ workflowId, trigger: schedule, nextAt: now, version: { revision: 1, digest: 'c'.repeat(64) }, enabled: true, activation: workflowId, control: 1 });
  const enqueue = vi.fn(), asked: Record<string, (ready: boolean) => void> = {};
  vi.spyOn(db.schedules, 'list').mockReturnValue([plan('first'), plan('second')] as never);
  vi.spyOn(db.schedules, 'get').mockImplementation(workflow => plan(workflow) as never);
  vi.spyOn(db.schedules, 'advance').mockReturnValue(undefined as never);
  vi.spyOn(db.runs, 'scheduled').mockReturnValue(false as never);
  vi.spyOn(db.publications, 'latest').mockImplementation(workflow => ({ stage: 'applied',
    card: { id: workflow, content: { action: 'publish', version: plan(workflow).version, name: workflow, project: 'personal', mailbox: 'apple', trigger: schedule } } }) as never);
  clock = scheduleRunner({ db, changed: vi.fn(), failed, now: () => now,
    mailReady: workflow => new Promise(resolve => { asked[workflow] = resolve; }), deploy: { state: () => 'ready', blocked: () => undefined, enqueue } });
  clock.connect();
  expect(Object.keys(asked)).toEqual(['first', 'second']);
  asked.second!(true);
  await vi.waitFor(() => expect(enqueue.mock.calls.map(call => call[0])).toEqual(['second']));
  asked.first!(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(enqueue).toHaveBeenCalledTimes(1);
});
