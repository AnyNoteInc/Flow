import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createSessionLogger, type SessionLogger } from '@flow/logging';
import { activityService, screenClock } from './activity';

it('measures only agent screen intervals across duplicate frames, takeover, return and cancellation', () => {
  const record = vi.fn();
  let now = 0;
  const accept = screenClock(record, () => now);
  const key = { runId: crypto.randomUUID(), threadId: crypto.randomUUID() };
  for (const state of ['running', 'running', 'pausing', 'paused', 'paused', 'resuming', 'running', 'stopped', 'stopped'] as const) {
    accept({ ...key, state });
    now += 1000;
  }
  expect(record.mock.calls).toEqual([['screen.use', key.runId, 3000], ['screen.takeover', key.runId],
    ['screen.release', key.runId], ['screen.use', key.runId, 1000]]);
});

it('rebuilds read-only, deduplicated history and log locations while rejecting corrupt or foreign records', async () => {
  const home = await mkdtemp(join(tmpdir(), 'flow-recount-'));
  const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
  let db: Storage | undefined;
  let logs: SessionLogger | undefined;
  let activity: ReturnType<typeof activityService> | undefined;
  /** Each count of the activity: over everything, or from the cursor. */
  const whole: boolean[] = [];
  const date = new Date().toLocaleDateString('sv-SE');
  const query = { from: date, to: date, who: 'all' as const };
  async function open(broken = false) {
    db = await openStorage(home, { mode: 'replay', migrationsFolder });
    logs = createSessionLogger(home, { onLine: line => activity!.written(line) });
    if (broken) vi.spyOn(logs, 'visit').mockRejectedValueOnce(new Error('Test read failure'));
    const { refresh } = db.activity;
    db.activity.refresh = (zone, history, full = false) => { whole.push(full); return refresh(zone, history, full); };
    activity = activityService(db, logs, vi.fn());
    await activity.start();
    return { store: db, ledger: logs, service: activity };
  }
  async function close() {
    activity?.close();
    await logs?.close();
    activity = undefined;
    logs = undefined;
    db?.close();
    db = undefined;
  }
  try {
    await Promise.all(['backups','state','logs/codex','logs/runs','logs/sessions','logs/processes','logs/archive']
      .map(dir => mkdir(join(home, dir), { recursive: true })));
    const first = await open();
    const { run } = first.store.runs.enqueue('engine-check', {
      source: 'manual', key: 'line', title: 'Test', project: 'demo', time: new Date().toISOString(),
    });
    first.store.runs.claim(1, ['engine-check']);
    first.store.runs.finish(run.id, 'completed');
    first.service.message();
    first.service.daily();
    first.service.daily();
    const lines = await first.ledger.query({ source: 'current', text: 'activity.record' });
    expect(lines).toHaveLength(3);
    expect(first.store.activity.query(query).totals.count).toBe(3);
    const fact = lines.find(item => (item.data?.fact as { kind: string }).kind === 'completed')!.data!.fact!;
    const patches: Record<string, string | number>[] = [{}, { mode: 'live', key: 'a'.repeat(64) }, { kind: 'arbitrary' }, { actor: 'me' },
      { at: Date.now() + 100000 }, { at: Date.UTC(10000, 0, 1) }, { duration: Number.MAX_SAFE_INTEGER },
      { extra: 'unknown' }];
    for (const patch of patches) {
      first.ledger.log('info', 'activity.record', 'Проверка', { data: { fact: { ...fact as object, ...patch } } });
    }
    const old=crypto.randomUUID();
    for (const [kind,channel,key,runId] of [['step','mail','b',old],['wait','inbox','c',old],
      ['wait','inbox','d',crypto.randomUUID()]] as const) {
      first.ledger.log('info','activity.record','Старый журнал',{data:{fact:{
        ...fact as object,key:key.repeat(64),kind,channel,runId,workflowId:'legacy-message',
      }}});
    }
    await first.ledger.list();
    await close();
    await rm(join(home, 'state/runtime.db'));
    const broken = await open(true);
    expect(broken.store.activity.query(query).totals.count).toBe(0);
    expect(broken.store.activity.recovered()).toBe(false);
    await close();
    const fresh = await open();
    expect(fresh.store.activity.recovered()).toBe(true);
    const result = fresh.store.activity.query(query);
    expect(result.recovered).toBe(3);
    expect(result.totals).toMatchObject({ count: 3, completed: 1 });
    const items = fresh.store.activity.day({ date, who: 'all' }).items;
    expect(items.every(item => item.historical && !item.itemId && !item.runId && !!item.log)).toBe(true);
    expect(fresh.store.runs.list()).toEqual([]);
    expect(fresh.store.inbox.list()).toEqual([]);
    const entry = items.find(item => item.kind === 'completed')!.log!;
    expect(await fresh.ledger.query({ source: entry.session, seq: entry.seq })).toHaveLength(1);
    fresh.service.daily();
    expect(fresh.store.activity.query(query)).toEqual(result);
    await close();
    // A usual start counts only what is new, and still sees what was recorded after the last count.
    const record = await openStorage(home, { mode: 'replay', migrationsFolder });
    record.activity.record('chat.message', crypto.randomUUID());
    record.close();
    whole.length = 0;
    const again = await open();
    expect(whole).toEqual([false]);
    expect(again.store.activity.query(query).totals.count).toBe(4);
  } finally { await close(); await rm(home, { recursive: true, force: true }); }
});
