import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createWatcher, type Watcher } from '@flow/watch';
import { observationHit, type GraphNode, type ObservationView } from '@flow/shared';
import { replyWaits, type ObservedWaits, type ReplyWaits } from './reply-wait';

let home: string;
let db: Storage;
let engine: Watcher;
let pending: ReplyWaits;
let runId: string;
let instant: number;
const owner = 'a'.repeat(64);
const resumeWait = vi.fn();
const cancel = vi.fn();
const failed = vi.fn();

beforeEach(async () => {
  instant = Date.now();
  home = mkdtempSync(join(tmpdir(), 'flow-early-'));
  for (const dir of ['state', 'backups']) mkdirSync(join(home, dir));
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  db.cursor('gitlab').save(null, 'recorded:1');
  const current = () => owner;
  engine = createWatcher({
    store: db.watches, current, limits: () => ({ maximum: 2, days: 14, semantic: true }),
    now: () => instant, check: vi.fn(), permitted: () => true, failed: vi.fn(), sensitive: () => false,
    notify: (user, hit) => { if (user && hit) pending.received(user, hit); },
  });
  resumeWait.mockClear();
  failed.mockClear();
  cancel.mockReset().mockImplementation(id => {
    const result = db.runs.finish(id, 'cancelled');
    if (result) pending.changed(result.run);
  });
  pending = replyWaits(db.runs, { resumeWait, cancel, fail: vi.fn() }, engine, current, failed);
  runId = launch('early');
});

function launch(key: string) {
  const { run } = db.runs.enqueue('daily', {
    source: 'manual', key, title: 'Проверка', project: 'billing', time: new Date().toISOString(),
  }, 0, { revision: 1, digest: 'c'.repeat(64) });
  const runId = run.id;
  pending.changed(run);
  const started = db.runs.claim(2, ['daily'])!;
  const executionId = key === 'early' ? '32' : '33';
  db.runs.bind(runId, executionId, 'flow');
  db.runs.begin(runId, 'wait', 'response');
  pending.register({ run: started, previous: [], signal: new AbortController().signal,
    request: { runId, executionId, nodeId: 'response', kind: 'wait' } },
  { id: 'response', name: 'Ожидание', type: 'wait', position: [0, 0],
    parameters: { target: 'mr-17', source: 'gitlab', timeoutMinutes: 1 } });
  return runId;
}
afterEach(async () => {
  await engine.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});
function comment() {
  engine.observe(db.routing.accept({
    source: 'gitlab', project: 'billing', eventType: 'mr.comment', externalId: 'mr-17',
    fingerprint: 'a'.repeat(64), key: 'mr-reply', title: 'Комментарий',
    time: new Date(instant).toISOString(), change: { revision: 2, actor: 'ivan', commentId: 'comment-2' },
  }, () => undefined).id);
}

it.each(['reply', 'timeout'])('holds an early %s until n8n confirms the pause', async outcome => {
  const [watch] = engine.list(owner);
  instant = Date.parse(watch!.expiresAt) - Number(outcome === 'reply');
  comment();
  instant += 10;
  engine.tick();
  expect(engine.hits(owner)).toHaveLength(1);
  expect(resumeWait).not.toHaveBeenCalled();
  db.runs.wait(runId);
  pending.changed(db.runs.get(runId));
  pending.changed(db.runs.get(runId));
  await Promise.resolve();
  pending.received(owner, engine.hits(owner)[0]!);
  expect(resumeWait).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId, executionId: '32' }), outcome);
  expect(cancel).not.toHaveBeenCalled();
});

it('discards the buffered reply on logout before the pause or cancellation can finish', async () => {
  comment();
  db.runs.wait(runId);
  pending.changed(db.runs.get(runId));
  pending.revoke();
  await Promise.resolve();
  pending.received(owner, engine.hits(owner)[0]!);
  expect(resumeWait).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(runId);
  expect(db.runs.get(runId).status).toBe('cancelled');
});

it('revokes both runs at the deadline before the timer fires without recursively expiring either wait', () => {
  const other = launch('other');
  instant = Math.max(...engine.list(owner).map(item => Date.parse(item.expiresAt)));
  expect(() => pending.revoke()).not.toThrow();
  engine.tick();
  expect(engine.list(owner).map(item => item.status)).toEqual(['cancelled', 'cancelled']);
  expect(engine.hits(owner)).toHaveLength(0);
  expect(db.runs.get(other).status).toBe('cancelled');
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(resumeWait).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it.each([owner, 'b'.repeat(64)])('never rebinds an old queued wait after sign-in (%s)', account => {
  let active = owner;
  const after = replyWaits(db.runs, { resumeWait, cancel, fail: vi.fn() }, engine, () => active, failed);
  const { run } = db.runs.enqueue('daily', {
    source: 'manual', key: 'paused', title: 'Проверка', project: 'billing', time: new Date().toISOString(),
  }, 0, { revision: 1, digest: 'c'.repeat(64) });
  after.changed(run);
  after.revoke();
  active = account;
  db.runs.control({ kind: 'priority', priority: 8, revision: 0, runId: run.id });
  // Even a duplicate admission notification must not confer new rights.
  after.changed(db.runs.get(run.id));
  const started = db.runs.claim(2, ['daily'])!;
  db.runs.bind(run.id, '44', 'flow');
  db.runs.begin(run.id, 'wait', 'response');
  expect(() => after.register({ run: started, previous: [], signal: new AbortController().signal,
    request: { runId: run.id, executionId: '44', nodeId: 'response', kind: 'wait' } },
  { id: 'response', name: 'Ожидание', type: 'wait', position: [0, 0],
    parameters: { target: 'mr-17', source: 'gitlab', timeoutMinutes: 1 } })).toThrow('Inactive wait');
  expect(engine.list(owner).some(item => item.runId === run.id)).toBe(false);
});

// S8-10: a process waits for an observation of anything.
const subject = { kind: 'page' as const, url: 'https://status.example/', login: false };
const observed: Extract<GraphNode, { type: 'wait' }> = { id: 'response', name: 'Когда поднимут', type: 'wait', position: [0, 0],
  parameters: { subject, rule: { kind: 'contains', text: 'Работает' }, everyMinutes: 15, timeoutMinutes: 60 } };
function observing() {
  pending.revoke();
  const start = vi.fn<ObservedWaits['start']>((user, run, title, parameters) => ({ ...parameters, version: 2, id: randomUUID(), revision: 1, title, repeat: false,
    action: { kind: 'notify' }, creator: 'process', runId: run.id, status: 'waiting', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1000).toISOString(),
    checkedAt: null, nextAt: null, error: null, last: null, timeoutMinutes: undefined }) as never);
  const cancelRun = vi.fn(), fail = vi.fn();
  const waits = replyWaits(db.runs, { resumeWait, cancel, fail }, engine, () => owner, failed, db, { start, cancelRun });
  const { run } = db.runs.enqueue('daily', { source: 'manual', key: 'observed', title: 'Проверка', project: 'billing', time: new Date().toISOString() },
    0, { revision: 1, digest: 'c'.repeat(64) });
  waits.changed(run);
  const started = db.runs.claim(10, ['daily'])!;
  db.runs.bind(run.id, '51', 'flow');
  db.runs.begin(run.id, 'wait', 'response');
  waits.register({ run: started, previous: [], signal: new AbortController().signal, request: { runId: run.id, executionId: '51', nodeId: 'response', kind: 'wait' } }, observed);
  const item = start.mock.results[0]!.value as ObservationView;
  const hit = (patch: object = {}) => observationHit.parse({ version: 2, id: randomUUID(), watchId: item.id, revision: 1, eventId: randomUUID(), runId: run.id, kind: 'page',
    title: item.title, shown: subject.url, creator: 'process', expired: false, at: new Date().toISOString(), action: { kind: 'notify' }, summary: 'Появился текст «Работает».',
    facts: { state: 'open' }, ...patch });
  const pause = async () => { db.runs.wait(run.id); waits.changed(db.runs.get(run.id)); await Promise.resolve(); };
  return { waits, run, hit, pause, start, cancelRun, fail };
}
it('goes on with what the observation found, under the name of the step', async () => {
  const { waits, run, hit, pause, start } = observing();
  expect(start).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ id: run.id }), 'Когда поднимут', observed.parameters);
  waits.observed(owner, hit({ watchId: randomUUID() }));
  expect(waits.found(run.id)).toBeUndefined();
  waits.observed(owner, hit());
  await pause();
  expect(resumeWait).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: run.id }), 'reply', 'Условие выполнено. Появился текст «Работает».');
  expect(waits.found(run.id)).toMatchObject({ title: 'Когда поднимут', facts: { state: 'open' } });
});
it('goes on without an answer when the time is up, and fails at once when nobody can read it', async () => {
  const late = observing();
  await late.pause();
  late.waits.observed(owner, late.hit({ eventId: undefined, expired: true, facts: undefined }));
  expect(resumeWait).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'timeout', 'Срок истёк, условие не выполнилось');
  expect(late.waits.found(late.run.id)).toBeUndefined();
});
it.each([['signin', true], ['access', true], ['gone', true], ['variable', true], ['unsupported', true], ['offline', false], ['quota', false], ['check', false]])(
  'on «%s» the run fails only when no later reading can help (%s)', async (trouble, fails) => {
    const { waits, run, hit, pause, fail } = observing();
    await pause();
    waits.observed(owner, hit({ trouble, facts: undefined }));
    expect(fail.mock.calls).toEqual(fails ? [[run.id]] : []);
    expect(resumeWait).not.toHaveBeenCalled();
  });
it('withdraws the observation with its run, and stops the run when the person stops the observation', () => {
  const stopped = observing();
  const { run } = db.runs.finish(stopped.run.id, 'cancelled')!;
  stopped.waits.changed(run);
  expect(stopped.cancelRun).toHaveBeenCalledExactlyOnceWith(owner, stopped.start.mock.results[0]!.value.id, run.id);
});
it('no longer waits for the objects of the former connections', () => {
  pending.revoke();
  const live = replyWaits({ ...db.runs, mode: 'live' }, { resumeWait, cancel, fail: vi.fn() }, engine, () => owner, failed, db, { start: vi.fn(), cancelRun: vi.fn() });
  const { run } = db.runs.enqueue('daily', { source: 'manual', key: 'old', title: 'Проверка', project: 'payments', time: new Date().toISOString() },
    0, { revision: 1, digest: 'c'.repeat(64) });
  live.changed(run);
  const started = db.runs.claim(10, ['daily'])!;
  db.runs.bind(run.id, '61', 'flow');
  db.runs.begin(run.id, 'wait', 'response');
  expect(() => live.register({ run: started, previous: [], signal: new AbortController().signal, request: { runId: run.id, executionId: '61', nodeId: 'response', kind: 'wait' } },
    { id: 'response', name: 'Ожидание', type: 'wait', position: [0, 0], parameters: { source: 'gitlab', target: 'mr-58', timeoutMinutes: 30 } })).toThrow('Inactive wait');
});
