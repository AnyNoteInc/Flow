import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage, type Storage } from '@flow/db';
import type { RoutedEvent, WatchInput, WatchVerdict } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWatcher, type WatchOptions, type Watcher } from './index.js';

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const time = Date.parse('2026-12-18T13:00:00Z');
const base: WatchInput = {
  project: 'billing', source: 'jira', target: 'PAY-241', repeat: false,
  condition: { event: 'issue.status', value: 'Done' }, action: { kind: 'notify' }, onExpiry: 'notify',
};
const user = { creator: 'user' as const };
let home: string;
let db: Storage;
let watches: Watcher;
let instant: number;
let current: string;
let permitted: boolean;
let check = vi.fn<WatchOptions['check']>();
const notify = vi.fn();
const data = () => openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../db/migrations') });
function boot() {
  watches = createWatcher({
    store: db.watches, limits: () => ({ maximum: 2, days: 14, semantic: true }),
    current: () => current, permitted: () => permitted, sensitive: text => text.includes('private-sample'),
    notify, now: () => instant, check, failed: () => { throw new Error('Unexpected observer failure'); },
  });
}
function send(revision: number, extra: Partial<RoutedEvent> = {}) {
  const input: RoutedEvent = {
    source: 'jira', project: 'billing', eventType: 'issue.status', externalId: 'PAY-241',
    fingerprint: '1'.repeat(64), key: 'case-' + revision, title: 'Статус задачи', state: 'Done',
    time: new Date(time + revision).toISOString(), change: { revision, actor: 'ivan' }, ...extra,
  };
  const { id } = db.routing.accept(input, () => undefined);
  watches.observe(id);
  return id;
}
function comment(revision: number, actor = 'ivan', text = 'Кэш обновлён', commentId = 'n' + revision) {
  return send(revision, { eventType: 'issue.comment', title: text, state: undefined, change: { revision, actor, commentId } });
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-watch-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  db = await data();
  db.cursor('jira').save(null, 'sample:241');
  instant = time;
  current = first;
  permitted = true;
  check = vi.fn<WatchOptions['check']>().mockResolvedValue({ match: true, summary: 'Кэш обновлён' });
  notify.mockReset();
  boot();
});
afterEach(async () => {
  await watches.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

it('seeds the current status, observes a fresh transition once and scopes notices by owner', () => {
  send(1);
  const watch = watches.create(first, base, user);
  send(2);
  expect(watches.hits(first)).toEqual([]);
  send(3, { state: 'Open' });
  const id = send(4);
  watches.observe(id);
  expect(watches.get(first, watch.id).status).toBe('triggered');
  expect(watches.hits(first)).toHaveLength(1);
  expect(watches.hits(second)).toEqual([]);
  expect(() => watches.get(second, watch.id)).toThrow();
  expect(() => watches.cancel(second, watch)).toThrow();
  expect(check).not.toHaveBeenCalled();
});

it('filters old, repeated and own comments and checks meaning only after all exact filters', async () => {
  comment(1);
  const watch = watches.create(first, { ...base, repeat: true, condition: {
    event: 'issue.comment', author: 'ivan', contains: 'кэш', meaning: 'Ответили по существу',
  } }, user);
  comment(2, 'self');
  comment(3, 'another');
  comment(4, 'ivan', 'Ответ без совпадения');
  comment(5, 'ivan', 'Кэш обновлён', 'n1');
  expect(check).not.toHaveBeenCalled();
  const id = comment(6);
  await watches.idle();
  watches.observe(id);
  expect(check).toHaveBeenCalledOnce();
  expect(watches.hits(first)).toHaveLength(1);
  expect(watches.get(first, watch.id).status).toBe('waiting');
  check.mockResolvedValueOnce({ match: false, summary: 'Не по теме' });
  comment(7);
  await watches.idle();
  expect(watches.hits(first)).toHaveLength(1);
  check.mockResolvedValueOnce({ match: true, summary: 'test', action: { kind: 'run' } } as WatchVerdict);
  comment(8);
  await watches.idle();
  expect(watches.get(first, watch.id).error).toBe('check');
  expect(watches.hits(first)).toHaveLength(1);
});

it('checks quotas, scope, access revocation and CAS edits without leaking replies', () => {
  permitted = false;
  const one = watches.create(first, base, user);
  expect(one.error).toBe('denied');
  send(1);
  expect(watches.hits(first)).toHaveLength(0);
  expect(() => watches.create(first, { ...base, condition: { event: 'mr.comment' } }, user)).toThrow();
  expect(() => watches.create(first, { ...base, target: 'private-sample' }, user)).toThrow();
  const two = watches.create(first, base, user);
  expect(() => watches.create(first, base, user)).toThrow();
  const updated = watches.update(first, two.id, { revision: 1, repeat: true });
  expect(() => watches.cancel(first, two)).toThrow();
  watches.cancel(first, updated);
  expect(watches.create(first, base, user).id).not.toBe(one.id);
  expect(watches.create(second, base, user).id).not.toBe(one.id);
});

it('cancels a pending semantic check and refuses a stale answer after a session change', async () => {
  let release!: (result: WatchVerdict) => void;
  check.mockImplementationOnce(() => new Promise(done => { release = done; }));
  const watch = watches.create(first, { ...base, condition: { event: 'issue.comment', meaning: 'Есть ответ?' } }, user);
  comment(1);
  watches.cancel(first, watch);
  expect(check.mock.calls[0]![2].aborted).toBe(true);
  release({ match: true, summary: 'Поздно' });
  await watches.idle();
  expect(watches.hits(first)).toEqual([]);
  expect(watches.get(first, watch.id).status).toBe('cancelled');
  current = second;
  watches.session();
  watches.create(first, { ...base, condition: { event: 'issue.comment', meaning: 'Есть ответ?' } }, user);
  comment(2);
  expect(check).toHaveBeenCalledOnce();
  current = first;
  watches.session();
  await watches.idle();
  expect(watches.hits(first)).toHaveLength(1);
});

it('processes an expired default deadline exactly once after sleep', () => {
  const watch = watches.create(first, { ...base, onExpiry: 'draft' }, user);
  expect(Date.parse(watch.expiresAt) - instant).toBe(14 * 86400_000);
  watches.suspend();
  instant += 15 * 86400_000;
  watches.resume();
  watches.resume();
  send(1);
  expect(watches.hits(first)).toMatchObject([{ watchId: watch.id, expired: true, action: { kind: 'draft' } }]);
  expect(watches.get(first, watch.id).status).toBe('expired');
});

it('keeps definitions across a runtime reset and rebuilds the baseline before accepting replies', async () => {
  const watch = watches.create(first, { ...base, condition: { event: 'issue.comment' } }, { creator: 'agent', threadId: randomUUID() });
  await watches.close();
  db.close();
  rmSync(join(home, 'state'), { recursive: true });
  mkdirSync(join(home, 'state'));
  db = await data();
  boot();
  expect(watches.get(first, watch.id).checkedAt).toBeNull();
  comment(1);
  db.cursor('jira').save(null, 'sample:241');
  watches.checked('jira', true);
  expect(watches.hits(first)).toEqual([]);
  comment(2);
  expect(watches.hits(first)).toMatchObject([{ watchId: watch.id, expired: false }]);
});

it('keeps the pending response across a deadline edit and ignores a stale verdict', async () => {
  let complete!: (value: WatchVerdict) => void;
  check.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const item = watches.create(first, { ...base, condition: { event: 'issue.comment', meaning: 'Есть ответ?' } }, user);
  comment(1);
  const edited = watches.update(first, item.id, { revision: item.revision, expiresAt: new Date(time + 90_000).toISOString() });
  complete({ match: true, summary: 'Старый вердикт' });
  await watches.idle();
  expect(check).toHaveBeenCalledTimes(2);
  expect(watches.hits(first)).toMatchObject([{ summary: 'Кэш обновлён', revision: edited.revision }]);
});

it.each(['expired', 'triggered'])('repairs an older configuration WAL using the durable %s receipt', async kind => {
  const item = watches.create(first, base, user);
  const file = join(home, 'flow.db');
  const previous = join(home, 'older.db');
  await watches.close();
  db.close();
  copyFileSync(file, previous);
  db = await data();
  boot();
  if (kind === 'expired') { instant += 15 * 86400_000; watches.tick(); } else send(1);
  await watches.close();
  db.close();
  copyFileSync(previous, file);
  db = await data();
  expect(db.watches.get(first, item.id).status).toBe('waiting');
  boot();
  send(2, { state: 'Open' });
  send(3);
  watches.tick();
  expect(watches.get(first, item.id).status).toBe(kind);
  expect(db.watches.active()).toEqual([]);
  expect(watches.hits(first)).toHaveLength(1);
});

it('rechecks access before committing the result of a delayed semantic check', async () => {
  let complete!: (value: WatchVerdict) => void;
  check.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const item = watches.create(first, { ...base, condition: { event: 'issue.comment', meaning: 'О кэше?' } }, user);
  comment(1);
  expect(check).toHaveBeenCalledOnce();
  permitted = false;
  complete({ match: true, summary: 'Закрытый ответ' });
  await watches.idle();
  expect(watches.hits(first)).toHaveLength(0);
  expect(watches.get(first, item.id).error).toBe('denied');
  comment(2);
  expect(check).toHaveBeenCalledOnce();
});

// GitLab names a pipeline with one id from start to finish, so its later status is not an old event (S6-17.3e3).
it('sees a running pipeline fail under the same revision, once, and ignores an older pipeline', () => {
  db.cursor('gitlab').save(null, 'sample:241');
  const pipeline = (revision: number, state: string) => send(revision, { source: 'gitlab', eventType: 'pipeline.status', externalId: 'mr-17', state,
    key: state + '-' + revision, fingerprint: (state === 'failed' ? '2' : '3').repeat(64) });
  pipeline(100, 'running');
  const watch = watches.create(first, { ...base, source: 'gitlab', target: 'mr-17', repeat: true, condition: { event: 'pipeline.status', value: 'failed' } }, user);
  pipeline(99, 'failed');
  expect(watches.hits(first)).toEqual([]);
  const id = pipeline(100, 'failed');
  watches.observe(id);
  expect(watches.hits(first).map(hit => [hit.watchId, hit.eventId])).toEqual([[watch.id, id]]);
});
