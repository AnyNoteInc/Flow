import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activityQuery } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '../migrations');
let home: string;
let db: Storage;
let now: number;
const year = { from: '2024-01-01', to: '2024-12-31', who: 'all' as const };
const zone = 'America/New_York';

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-activity-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  db = await openStorage(home, { mode: 'replay', migrationsFolder });
  now = Date.parse('2024-01-01T00:00:00.000Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

function manual(key: string) {
  const id = db.runs.enqueue('engine-check', { source: 'manual', key, project: 'demo',
    title: 'private-source-title', time: new Date(now).toISOString() }).run.id;
  db.runs.claim(1, ['engine-check']);
  return id;
}

it('aggregates a leap year, exact outcomes, both actors and all groupings without scanning live rows on read', () => {
  for (let i = 0; i < 366; i++) {
    const id = manual('day-' + i);
    db.runs.finish(id, i === 0 ? 'failed' : i === 1 ? 'cancelled' : i === 2 ? 'interrupted' : 'completed');
    now += 86_400_000;
  }
  db.activity.refresh('UTC');
  const report = db.activity.query(year);
  expect(report.entries).toHaveLength(366);
  expect(report.entries.every(row => row.count === 2)).toBe(true);
  expect(report.hours).toHaveLength(7);
  expect(report.totals).toMatchObject({ count: 732, completed: 363, failed: 1, cancelled: 1, interrupted: 1, tokens: null });
  expect(db.activity.query({ ...year, who: 'me' }).totals).toMatchObject({ count: 366, completed: 0 });
  expect(db.activity.query({ ...year, who: 'agents' }).totals).toMatchObject({ count: 366, completed: 363 });
  for (const [groupBy, label] of [['process', 'engine-check'], ['repo', 'demo'], ['channel', 'manual'], ['agent', 'process']] as const) {
    const result = db.activity.query({ ...year, who: 'agents', groupBy });
    expect(result.groups[0]).toMatchObject({ group: label, totals: { count: 366 } });
  }
  expect(db.activity.refresh('UTC')).toBe(false);
  db.activity.refresh('UTC', [], true);
  db.activity.refresh('UTC', [], true);
  expect(db.activity.query(year)).toEqual(report);
  expect(JSON.stringify(db.activity.unlinked())).not.toContain('private-source-title');
  const raw = new Database(join(home, 'state/runtime.db'));
  try {
    raw.exec('DELETE FROM activity_daily');
    expect(db.activity.query(year).totals.count).toBe(0);
    db.activity.refresh('UTC', [], true);
    expect(db.activity.query(year)).toEqual(report);
  } finally { raw.close(); }
  expect(activityQuery.safeParse({ ...year, from: '2023-12-31' }).success).toBe(false);
  expect(activityQuery.safeParse({ ...year, to: '2023-10-12' }).success).toBe(false);
});

it('records each approval once, measures confirmed waits, removes actionable links on pruning and omits content', () => {
  for (const decision of ['approve', 'reject', 'return'] as const) {
    const { run } = db.runs.enqueue('sentry-fix', { source: 'sentry', key: decision, project: 'billing',
      title: 'Проверка', time: new Date(now).toISOString() });
    db.runs.claim(1, ['sentry-fix']);
    db.runs.begin(run.id, 'approval');
    const item = db.inbox.create(run.id, {
      kind: 'change', project: 'billing', issue: 'PAY-1', round: 1, diff: '+ private patch', report: 'Private report',
      review: 'OK', tests: ['Private tests'], verification: { mode: 'skipped', message: 'Skipped', screenshots: [] },
      draft: 'private draft',
    });
    now += 500;
    db.runs.wait(run.id);
    now += 1_900;
    const edited = db.inbox.decide({ id: item.id, version: 1, digest: item.digest, decision: 'edit', patch: 'private edit' });
    now += 100;
    const receipt = { id: item.id, version: 2, digest: edited.digest };
    db.inbox.decideAndResume(decision === 'return' ? { ...receipt, decision, patch: 'private comment' } :
      { ...receipt, decision });
    db.runs.claim(1, ['sentry-fix']);
    db.activity.record('screen.use', run.id, 1200);
    db.runs.finish(run.id, 'completed');
  }
  db.activity.refresh('UTC');
  const stats = db.activity.query(year).totals;
  expect(stats).toMatchObject({ approve: 1, reject: 1, return: 1, edit: 3, completed: 3, waitMs: 6000, screenMs: 3600 });
  const day = { date: '2024-01-01', who: 'me' as const };
  expect(db.activity.day(day).items.every(row => row.runId && row.itemId)).toBe(true);
  expect(db.activity.day(day).items).toHaveLength(6);
  expect(JSON.stringify(db.activity.unlinked())).not.toMatch(/private/i);
  expect(db.runs.prune(now + 1)).toBe(3);
  expect(db.activity.day(day).items.every(row => !row.runId && !row.itemId)).toBe(true);
  db.activity.refresh('UTC', [], true);
  expect(db.activity.query(year).totals).toEqual(stats);
});

it('handles a repeated hour, a skipped hour, midnight and different default time zones without losing events', () => {
  const record = (time: string) => {
    now = Date.parse(time);
    db.activity.record('chat.message', randomUUID());
  };
  for (const ts of ['2024-11-03T05:12Z','2024-11-03T06:14Z','2024-03-10T06:59Z','2024-03-10T07:01Z','2024-12-31T20:15Z']) record(ts);
  db.activity.refresh(zone);
  const view = { who: 'me' as const, date: '2024-11-03' };
  expect(db.activity.day({ ...view, hour: 1 }).items).toHaveLength(2);
  expect(db.activity.day({ ...view, date: '2024-03-10', hour: 2 }).items).toHaveLength(0);
  expect(db.activity.day({ ...view, date: '2024-03-10', hour: 3 }).items).toHaveLength(1);
  db.activity.refresh('Asia/Kathmandu');
  expect(db.activity.query(year).totals.count).toBe(4);
  expect(db.activity.day({ ...view, date: '2025-01-01', hour: 2 }).items).toHaveLength(1);
  db.activity.refresh('UTC');
  expect(db.activity.query(year).totals.count).toBe(5);
  expect(db.activity.day({ ...view, hour: 5 }).items).toHaveLength(1);
});

it('pages equal instants by key and scopes audit rows to the current mode', async () => {
  for (let i = 0; i < 91; i++) db.activity.record('chat.message', randomUUID());
  db.setSettings('general', { theme: 'dark' });
  db.activity.refresh('UTC');
  const view = { date: year.from, who: 'all' as const };
  const page = db.activity.day(view);
  const second = db.activity.day({ ...view, before: page.next });
  expect(page.items).toHaveLength(80);
  expect(new Set([...page.items, ...second.items].map(row => row.key)).size).toBe(92);
  expect(second.next).toBeUndefined();
  db.close();
  db = await openStorage(home, { mode: 'live', migrationsFolder });
  db.activity.refresh('UTC');
  expect(db.activity.query(year).totals.count).toBe(0);
});

it('counts final tool outcomes once and reads the role from the pinned graph independently of the model', async () => {
  const { summaryGraph } = await import('@flow/shared');
  for (const status of ['completed','failed']) {
    const entry = { subject: { role: 'chat' as const, threadId: randomUUID() }, name: 'workflow_publish' as const };
    db.permissions.audit({ ...entry, status: 'asked' });
    db.permissions.audit({ ...entry, status });
  }
  const graph = summaryGraph('sample', 'billing', 'billing');
  const node = graph.nodes[1]!;
  if (node.type !== 'agent') throw new Error('Missing agent');
  let revision = 0;
  for (const role of ['reviewer','developer'] as const) {
    node.parameters.role = role;
    const version = { revision: ++revision, digest: String(revision).repeat(64) };
    db.graphs.remember({ graph, ...version }, { by: 'user', tool: 'save' });
    const run = db.runs.enqueue('sample', { source: 'manual', key: role, title: 'Role', project: 'billing',
      time: new Date(now).toISOString() }, 0, version).run;
    db.runs.claim(1, ['sample']);
    const step = db.runs.begin(run.id, 'agent', node.id);
    db.runs.complete(step.id, { model: 'default' });
    db.runs.finish(run.id, 'completed');
  }
  db.activity.refresh('UTC');
  const rows = db.activity.day({ date: year.from, who: 'agents' }).items;
  expect(rows.filter(item => item.kind === 'step').map(item => item.agent).sort()).toEqual(['developer', 'reviewer']);
  expect(rows.filter(item => item.kind === 'tool')).toHaveLength(2);
});
