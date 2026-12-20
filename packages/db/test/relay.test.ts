import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openRelayQueue, type RelayQueue } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '..', 'migrations', 'relay');
const device = 'device-' + '0'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12);
let root: string;
let queue: RelayQueue | undefined;
let clock = Date.parse('2026-12-19T09:00:00Z');
const open = (consumers = ['team-core', device]) => {
  queue?.close();
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder, consumers, now: () => clock });
  return queue;
};
const event = (n: number, key = 'k' + n) => ({
  source: 'sentry' as const, eventType: 'issue.created', externalId: String(n), fingerprint: String(n % 10).repeat(64),
  key, project: 'billing', title: 'Ошибка ' + n, time: new Date(clock).toISOString(),
});

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'flow-relay-')); clock = Date.parse('2026-12-19T09:00:00Z'); });
afterEach(() => { queue?.close(); queue = undefined; rmSync(root, { recursive: true, force: true }); });

it('stores a redelivered webhook once and pages in order', () => {
  const q = open();
  expect(q.append(event(1))).toEqual({ sequence: 1, duplicate: false });
  expect(q.append(event(1))).toEqual({ sequence: 1, duplicate: true });
  q.append(event(2));
  q.append(event(3));
  const page = q.read('team-core', 0, 2);
  expect(page.events.map(item => item.sequence)).toEqual([1, 2]);
  expect(page).toMatchObject({ next: 2, more: true });
  expect(q.read('team-core', 2, 2)).toMatchObject({ next: 3, more: false });
  expect(q.read('team-core', 3, 2)).toEqual({ events: [], next: 3, more: false });
});

it('never returns acknowledged events, keeps cursors per consumer and survives a restart', () => {
  let q = open();
  for (const n of [1, 2, 3]) q.append(event(n));
  expect(q.ack('team-core', 2)).toBe(2);
  expect(q.ack('team-core', 1)).toBe(2);
  expect(q.read('team-core', 0, 10).events.map(item => item.sequence)).toEqual([3]);
  expect(q.read(device, 0, 10).events).toHaveLength(3);
  expect(() => q.ack('team-core', 4)).toThrow('Cursor beyond the queue');
  expect(() => q.ack('team-core', 0)).toThrow();
  expect(() => q.read('device-unknown', 0, 1)).toThrow();
  q = open();
  expect(q.acknowledged('team-core')).toBe(2);
  expect(q.append(event(3))).toEqual({ sequence: 3, duplicate: true });
  expect(q.read('team-core', 0, 10).events.map(item => item.sequence)).toEqual([3]);
});

it('removes events by age even if a consumer stalls and reports the gap once', () => {
  let q = open();
  for (const n of [1, 2, 3]) q.append(event(n));
  q.ack('team-core', 3);
  q.ack(device, 1);
  clock += 14.5 * 86_400_000;
  // Past the retention but within the extra day the dedupe keys stay (S5-14).
  expect(q.prune(14)).toBe(0);
  expect(q.append(event(2))).toMatchObject({ duplicate: true });
  clock += 1.5 * 86_400_000;
  q.append(event(4));
  expect(q.prune(14)).toBe(3);
  expect(q.prune(14)).toBe(0);
  expect(q.read('team-core', 0, 10)).toMatchObject({ next: 4, more: false });
  expect(q.read('team-core', 0, 10).gap).toBeUndefined();
  const behind = q.read(device, 0, 10);
  expect(behind).toMatchObject({ gap: true, next: 4 });
  expect(behind.events.map(item => item.sequence)).toEqual([4]);
  expect(q.acknowledged(device)).toBe(3);
  expect(q.read(device, 0, 10).gap).toBeUndefined();
  expect(q.latest()).toBe(4);
  expect(q.append(event(5)).sequence).toBe(5);
  q = open(['team-core']);
  expect(() => q.read(device, 0, 1)).toThrow('Unknown relay consumer');
});

it('starts a new consumer at the end of the queue instead of replaying history', () => {
  let q = open(['team-core']);
  for (const n of [1, 2]) q.append(event(n));
  q = open(['team-core', device]);
  expect(q.acknowledged(device)).toBe(2);
  expect(q.read(device, 0, 10).events).toHaveLength(0);
  q.append(event(3));
  expect(q.read(device, 0, 10).events.map(item => item.sequence)).toEqual([3]);
  expect(q.read('team-core', 0, 10).events).toHaveLength(3);
});

it('forgets an idle brokered device cursor after the retention period, so revoked devices stop counting (S5-15)', () => {
  queue = openRelayQueue(join(root, 'relay.db'), { migrationsFolder, consumers: ['team-core'], brokered: true, now: () => clock });
  queue.subscribe(device);
  expect(queue.read(device, 0, 10).events).toEqual([]);
  clock += 10 * 86_400_000;
  queue.prune(14);
  expect(queue.acknowledged(device)).toBe(0);
  clock += 6 * 86_400_000;
  queue.prune(14);
  expect(() => queue!.read(device, 0, 10)).toThrow('Unknown relay consumer');
  // The device subscribes again at the end on its next pull through the core.
  queue.append(event(1));
  queue.subscribe(device);
  expect(queue.read(device, 0, 10).events).toEqual([]);
  expect(queue.acknowledged('team-core')).toBe(0);
});
