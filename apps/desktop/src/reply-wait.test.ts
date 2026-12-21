import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createWatcher, type Watcher } from '@flow/watch';
import { replyWaits, type ReplyWaits } from './reply-wait';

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
  pending = replyWaits(db.runs, { resumeWait, cancel }, engine, current, failed);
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
  const after = replyWaits(db.runs, { resumeWait, cancel }, engine, () => active, failed);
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

// S6-17.3b: outside the test profile a wait follows a comment on the named MR or issue of the run's project.
it('waits for the named merge request or issue of the run project outside the test profile', () => {
  pending.revoke();
  const live = replyWaits(db.runs, { resumeWait, cancel }, engine, () => owner, failed, db, true);
  const start = (key: string, project: string) => {
    const { run } = db.runs.enqueue('daily', { source: 'manual', key, title: 'Проверка', project, time: new Date().toISOString() },
      0, { revision: 1, digest: 'c'.repeat(64) });
    live.changed(run);
    const started = db.runs.claim(10, ['daily'])!;
    db.runs.bind(run.id, key === 'mr' ? '51' : key === 'issue' ? '52' : '53', 'flow');
    db.runs.begin(run.id, 'wait', 'response');
    return { run: started, executionId: key === 'mr' ? '51' : key === 'issue' ? '52' : '53' };
  };
  const register = (key: string, parameters: { source: 'gitlab' | 'jira' | 'sentry'; target: string }) => {
    const { run, executionId } = start(key, 'payments');
    live.register({ run, previous: [], signal: new AbortController().signal, request: { runId: run.id, executionId, nodeId: 'response', kind: 'wait' } },
      { id: 'response', name: 'Ожидание', type: 'wait', position: [0, 0], parameters: { ...parameters, timeoutMinutes: 30 } });
  };
  register('mr', { source: 'gitlab', target: 'mr-58' });
  register('issue', { source: 'jira', target: 'PAY-12' });
  expect(engine.list(owner).filter(item => item.status === 'waiting').map(item => [item.source, item.project, item.target, item.condition.event]))
    .toEqual(expect.arrayContaining([['gitlab', 'payments', 'mr-58', 'mr.comment'], ['jira', 'pay', 'PAY-12', 'issue.comment']]));
  expect(() => register('sentry', { source: 'sentry', target: '5521' })).toThrow('Inactive wait');
});
