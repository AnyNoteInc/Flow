import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStorage, type Storage } from '@flow/db';
import type { ObservationHit, ObservationInput, ObservationView, Reading } from '@flow/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObserver, type Observer, type ObserverOptions, type ReadResult } from './observer.js';

const first = 'a'.repeat(64), second = 'b'.repeat(64), minute = 60_000;
const start = Date.parse('2026-12-26T10:00:00Z');
const user = { creator: 'user' as const };
const input = (patch: Partial<ObservationInput> = {}): ObservationInput => ({ version: 2, title: 'Моя страница', subject: { kind: 'page', url: 'https://example.com/', login: false },
  rule: { kind: 'contains', text: 'готово' }, everyMinutes: 15, repeat: false, action: { kind: 'notify' }, ...patch });
const page = (text: string, facts: Reading['facts'] = {}): Reading => ({ title: 'Страница', text, facts });
let home: string, db: Storage, observer: Observer, instant: number, current: string | undefined, answer: ReadResult;
let limits: ReturnType<ObserverOptions['limits']>;
const read = vi.fn<ObserverOptions['read']>(), check = vi.fn<ObserverOptions['check']>(), hits: ObservationHit[] = [];
const migrations = join(import.meta.dirname, '../../db/migrations');
function boot(store = db.observations, failed: () => void = () => { throw new Error('Unexpected failure'); }) {
  observer = createObserver({
    store, limits: () => limits, current: () => current, read, check, now: () => instant, pause: async () => undefined,
    sensitive: text => text.includes('private-sample'), notify: (_, hit) => { if (hit) hits.push(hit); }, failed,
  });
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-observe-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  db = await openStorage(home, { mode: 'live', migrationsFolder: migrations });
  instant = start; current = first; answer = page('ждём'); hits.length = 0;
  limits = { maximum: 5, days: 14, semantic: true, checks: { each: 2, day: 3 } };
  read.mockReset().mockImplementation(async () => answer);
  check.mockReset().mockResolvedValue({ match: true, summary: 'Срок назвали' });
  boot();
});
afterEach(async () => {
  await observer.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});
const make = (patch?: Partial<ObservationInput>, origin: Parameters<Observer['create']>[2] = user) => {
  const made = observer.create(first, input(patch), origin);
  if (typeof made === 'string') throw new Error(made);
  return made;
};
async function pass(minutes: number, next?: ReadResult) {
  if (next) answer = next;
  instant += minutes * minute;
  observer.tick();
  await observer.idle();
}
const state = (item: ObservationView) => observer.get(first, item.id);
const cards = () => db.notices.list(first);

it('reads at once and then on schedule, tells once and stops', async () => {
  const item = make();
  await observer.idle();
  expect(state(item)).toMatchObject({ status: 'waiting', error: null, checkedAt: new Date(start).toISOString(), nextAt: new Date(start + 15 * minute).toISOString(),
    last: { title: 'Страница' } });
  await pass(5, page('готово'));
  expect(read).toHaveBeenCalledTimes(1);
  await pass(10);
  expect(read).toHaveBeenCalledTimes(2);
  expect(hits).toMatchObject([{ title: 'Моя страница', shown: 'https://example.com/', link: 'https://example.com/', expired: false, summary: 'Страница\nПоявился текст «готово».' }]);
  expect(cards()).toMatchObject([{ status: 'pending', hit: { version: 2, watchId: item.id } }]);
  expect(db.observations.pending(first)).toBe(1);
  expect(state(item)).toMatchObject({ status: 'triggered', nextAt: null });
  await pass(60, page('ждём'));
  await pass(60, page('готово'));
  expect(hits).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observer.readings(first, item.id).map(row => row.outcome)).toEqual(['match', 'base']);
  db.notices.decide(first, { id: cards()[0]!.id, version: cards()[0]!.version, digest: cards()[0]!.digest, decision: 'read' }, true);
  expect(db.observations.pending(first)).toBe(0);
});

it('keeps one card open and only readings behind it', async () => {
  const item = make({ rule: { kind: 'changed' }, repeat: true });
  await observer.idle();
  for (let n = 1; n <= 25; n++) await pass(15, page('версия ' + n));
  expect(hits).toHaveLength(1);
  expect(cards()).toHaveLength(1);
  const rows = observer.readings(first, item.id);
  expect(rows).toHaveLength(20);
  expect(rows.filter(row => row.start)).toHaveLength(2);
  const [card] = cards();
  db.notices.decide(first, { id: card!.id, version: card!.version, digest: card!.digest, decision: 'read' }, true);
  await pass(15);
  expect(hits).toHaveLength(1);
  await pass(15, page('версия новая'));
  expect(hits).toHaveLength(2);
});

it('asks for the page by its mark and keeps an unchanged one out of the history', async () => {
  const item = make();
  answer = { ...page('ждём'), tag: '"one"' };
  await observer.idle();
  await pass(15, { ...page('ждём'), tag: '"one"' });
  await pass(15, 'same');
  expect(read.mock.calls.map(([target]) => target.tag)).toEqual([undefined, undefined, '"one"']);
  expect(observer.readings(first, item.id)).toHaveLength(1);
  expect(state(item)).toMatchObject({ error: null, checkedAt: new Date(instant).toISOString() });
});

describe('what cannot be read', () => {
  it('waits longer each time, tells after five failures and closes its card when it is over', async () => {
    const item = make();
    await observer.idle();
    answer = { failed: 'offline' };
    const waits: number[] = [];
    await pass(15);
    for (let n = 0; n < 6; n++) {
      const wait = (Date.parse(state(item).nextAt!) - instant) / minute;
      waits.push(wait);
      expect(hits).toHaveLength(n < 4 ? 0 : 1);
      await pass(wait);
    }
    expect(waits).toEqual([30, 60, 120, 240, 360, 360]);
    expect(cards()).toMatchObject([{ status: 'pending', hit: { trouble: 'offline', expired: false } }]);
    expect(state(item)).toMatchObject({ status: 'waiting', error: 'offline' });
    await pass(360, page('ждём'));
    expect(cards()[0]).toMatchObject({ status: 'expired' });
    expect(state(item).error).toBeNull();
    await pass(15, page('готово'));
    expect(hits).toHaveLength(2);
  });
  it('asks for a sign-in at once and only once', async () => {
    answer = { failed: 'signin' };
    make();
    await observer.idle();
    await pass(30);
    expect(hits).toMatchObject([{ trouble: 'signin' }]);
  });
  it('waits as long as the server says and never takes a limit for a broken subject', async () => {
    const item = make();
    await observer.idle();
    for (let n = 0; n < 7; n++) await pass(60, { failed: 'quota', retryAfter: 1800 });
    expect(Date.parse(state(item).nextAt!) - instant).toBe(30 * minute);
    expect(state(item).error).toBe('quota');
    expect(hits).toEqual([]);
  });
  it('does not keep a reading with a secret and does not fire on a number that is gone', async () => {
    answer = page('Ошибок: 5');
    const item = make({ rule: { kind: 'number', after: 'Ошибок', op: 'below', value: 3 } });
    await observer.idle();
    await pass(15, page('Ошибок: private-sample 1'));
    expect(state(item).error).toBe('check');
    await pass(60, page('Нет данных'));
    expect(state(item).error).toBe('check');
    expect(JSON.stringify(observer.readings(first, item.id))).not.toContain('private-sample');
    expect(hits).toEqual([]);
    await pass(120, page('Ошибок: 2'));
    expect(hits).toHaveLength(1);
  });
});

describe('Codex', () => {
  const words = { rule: { kind: 'words' as const, text: 'Назвали срок' }, repeat: true };
  it('is asked only after a change, with both texts and without code, and tells only news', async () => {
    const item = make(words);
    await observer.idle();
    await pass(15);
    expect(check).not.toHaveBeenCalled();
    await pass(15, page('Срок — пятница\n```\ncode\n```'));
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]![1]).toMatchObject({ condition: 'Назвали срок', before: 'ждём' });
    expect(check.mock.calls[0]![1].now).toContain('Срок — пятница');
    expect(check.mock.calls[0]![1].now).not.toContain('code');
    expect(hits).toMatchObject([{ summary: 'Срок назвали' }]);
    await pass(15, page('Срок — суббота'));
    expect(check).toHaveBeenCalledTimes(2);
    expect(hits).toHaveLength(1);
    expect(observer.readings(first, item.id).map(row => row.outcome)).toEqual(['no', 'match', 'base']);
  });
  it('stays within the budget of the day and goes on the next day', async () => {
    check.mockResolvedValue({ match: false, summary: 'Нет' });
    const item = make(words);
    await observer.idle();
    for (let n = 0; n < 4; n++) await pass(15, page('версия ' + n));
    expect(check).toHaveBeenCalledTimes(2);
    expect(state(item).error).toBe('budget');
    const other = make({ ...words, title: 'Другая' });
    await observer.idle();
    await pass(15, page('ещё одна'));
    await pass(15, page('и ещё одна'));
    expect(check).toHaveBeenCalledTimes(3);
    expect(state(other).error).toBe('budget');
    await pass(24 * 60);
    expect(check).toHaveBeenCalledTimes(5);
    expect([state(item).error, state(other).error]).toEqual([null, null]);
  });
  it('tries again when there is no answer, and says so when there is none at all', async () => {
    limits.checks = { each: 9, day: 9 };
    check.mockRejectedValue(new Error('Busy'));
    const item = make(words);
    await observer.idle();
    await pass(15, page('Срок — пятница'));
    await pass(15);
    expect(state(item).error).toBeNull();
    await pass(15);
    expect(check).toHaveBeenCalledTimes(3);
    expect(state(item).error).toBe('check');
    expect(hits).toEqual([]);
  });
  it('is not asked when the person switched it off', () => {
    limits.semantic = false;
    expect(observer.create(first, input(words), user)).toBe('words');
  });
});

it('ends at its term, and only the term of others is watched', async () => {
  const item = make({ expiresAt: new Date(start + 20 * minute).toISOString() });
  await observer.idle();
  await pass(21);
  expect(state(item)).toMatchObject({ status: 'expired' });
  expect(hits).toMatchObject([{ expired: true, action: { kind: 'notify' } }]);
  const mine = make();
  await observer.idle();
  const calls = read.mock.calls.length;
  current = second;
  observer.session();
  await pass(60);
  expect(read).toHaveBeenCalledTimes(calls);
  expect(observer.list(second)).toEqual([]);
  expect(() => observer.get(second, mine.id)).toThrow();
  current = first;
  observer.session();
  await observer.idle();
  expect(read).toHaveBeenCalledTimes(calls + 1);
});

it('drops a reading that ended after the observation changed', async () => {
  const item = make();
  await observer.idle();
  let release: (result: ReadResult) => void = () => {};
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  instant += 15 * minute;
  observer.tick();
  const changed = observer.update(first, item.id, { revision: 1, title: 'Новое имя', rule: { kind: 'contains', text: 'другое' } });
  expect(changed).toMatchObject({ revision: 2, title: 'Новое имя' });
  expect(observer.update(first, item.id, { revision: 1, title: 'Ещё' })).toBe('stale');
  release(page('готово другое'));
  await observer.idle();
  // The new condition starts from its own first reading.
  expect(hits).toEqual([]);
  expect(read).toHaveBeenCalledTimes(3);
  await pass(15, page('другое'));
  expect(hits).toHaveLength(1);
});

it('refuses what it cannot keep', () => {
  expect(observer.create(first, input({ title: 'private-sample' }), user)).toBe('secret');
  expect(observer.create(first, input({ expiresAt: new Date(start - 1).toISOString() }), user)).toBe('late');
  limits.maximum = 1;
  make();
  expect(observer.create(first, input(), user)).toBe('limit');
  expect(observer.update(first, observer.list(first)[0]!.id, { revision: 1, everyMinutes: 15, expiresAt: new Date(start - 1).toISOString() })).toBe('late');
  expect(() => observer.update(first, observer.list(first)[0]!.id, { revision: 1, everyMinutes: 1 })).toThrow();
  const id = crypto.randomUUID();
  limits.maximum = 5;
  const made = observer.create(first, input(), { creator: 'agent', threadId: crypto.randomUUID() }, {}, id);
  expect(observer.create(first, input(), { creator: 'agent', threadId: crypto.randomUUID() }, {}, id)).toEqual(made);
});

it('lets a waiting process go on without a card and stops it when the address is closed', async () => {
  const run = crypto.randomUUID();
  answer = page('уже готово');
  make({}, { creator: 'process', runId: run });
  await observer.idle();
  expect(hits).toMatchObject([{ creator: 'process', runId: run, expired: false }]);
  expect(cards()).toEqual([]);
  answer = { failed: 'gone' };
  const lost = make({}, { creator: 'process', runId: run });
  await observer.idle();
  expect(hits[1]).toMatchObject({ trouble: 'gone', watchId: lost.id });
  expect(observer.update(first, lost.id, { revision: 1, title: 'x' })).toBe('stale');
  observer.cancelRun(first, lost.id, run);
  expect(state(lost).status).toBe('cancelled');
});

it('spreads what is due after sleep and reads no more than four pages at once', async () => {
  limits.maximum = 20;
  let open = 0, most = 0;
  read.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise(resolve => setImmediate(resolve)); open--; return answer; });
  for (let n = 0; n < 12; n++) make({ title: 'Страница ' + n });
  await observer.idle();
  expect(most).toBe(4);
  read.mockClear();
  observer.suspend();
  instant += 8 * 60 * minute;
  observer.tick();
  expect(read).not.toHaveBeenCalled();
  observer.resume();
  await observer.idle();
  expect(read).toHaveBeenCalledTimes(4);
  await pass(1);
  expect(read).toHaveBeenCalledTimes(12);
});

it('shows the form what it found without keeping it', async () => {
  const signal = new AbortController().signal, subject = input().subject;
  answer = page('Ошибок: 12');
  expect(await observer.probe({ owner: first, place: {}, subject, rule: { kind: 'number', op: 'above', value: 10 } }, signal))
    .toEqual({ ok: true, title: 'Страница', facts: {}, start: 'Ошибок: 12', value: 12, holds: true, restless: false });
  let n = 0;
  read.mockImplementation(async () => page('Посетителей ' + ++n));
  expect(await observer.probe({ owner: first, place: {}, subject }, signal)).toMatchObject({ restless: true, holds: null, value: null });
  // The condition the person writes next is tried on what was read, and not for long.
  const reads = read.mock.calls.length, rule = { kind: 'contains' as const, text: 'нет такого' };
  expect(await observer.probe({ owner: first, place: {}, subject, rule }, signal)).toMatchObject({ ok: true, holds: false });
  expect(read).toHaveBeenCalledTimes(reads);
  expect(await observer.probe({ owner: second, place: {}, subject, rule }, signal)).toMatchObject({ ok: true });
  expect(read.mock.calls.length).toBeGreaterThan(reads);
  read.mockResolvedValue({ failed: 'signin' });
  expect(await observer.probe({ owner: first, place: {}, subject }, signal)).toEqual({ ok: false, reason: 'signin' });
  read.mockResolvedValue(page('private-sample'));
  expect(await observer.probe({ owner: first, place: {}, subject }, signal)).toEqual({ ok: false, reason: 'check' });
  expect(observer.list(first)).toEqual([]);
});

describe('one broken observation', () => {
  // As Grafana writes a link: four variables of 190 letters each become an address longer than a card holds.
  const wide = Object.fromEntries(['team', 'service', 'region', 'stand'].map(name => [name, ['Ж'.repeat(190)]]));
  const chart = { kind: 'grafana' as const, origin: 'https://grafana.example', dashboard: 'shop', panel: 2, variables: wide, login: false };
  const raw = (text: string, ...values: (string | number)[]) => {
    const file = new DatabaseSync(join(home, 'flow.db'));
    try { file.prepare(text).run(...values); } finally { file.close(); }
  };
  it('is refused when a card could not show its address', () => {
    expect(observer.create(first, input({ subject: chart }), user)).toBe('long');
    expect(observer.list(first)).toEqual([]);
  });
  it('is told and ends when an earlier version kept such an address', async () => {
    const { id } = make({ rule: { kind: 'changed' } }), old = make({ title: 'Срок' });
    await observer.idle();
    raw("UPDATE watches SET definition=json_set(definition,'$.subject',json(?)) WHERE id IN (?,?)", JSON.stringify(chart), id, old.id);
    await pass(15, page('другое'));
    expect(hits).toMatchObject([{ watchId: id, expired: false }]);
    expect(hits[0]!.shown.length).toBeLessThanOrEqual(4300);
    expect(hits[0]!.link).toBeUndefined();
    instant += 15 * 24 * 60 * minute;
    observer.tick();
    expect(hits[1]).toMatchObject({ watchId: old.id, expired: true });
  });
  it('is put off by its interval when it cannot be saved, and the others go on', async () => {
    await observer.close();
    const failed = vi.fn(), store = { ...db.observations };
    let broken = '';
    store.record = (owner, ref, ...rest) => { if (ref.id === broken) throw new Error('No space'); return db.observations.record(owner, ref, ...rest); };
    boot(store, failed);
    const bad = make({ rule: { kind: 'changed' }, repeat: true });
    broken = bad.id;
    make({ rule: { kind: 'changed' }, title: 'Вторая' });
    await observer.idle();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(read).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(state(bad).nextAt).toBe(new Date(start + 15 * minute).toISOString());
    await pass(15, page('другое'));
    expect(hits).toMatchObject([{ title: 'Вторая' }]);
  });
  it('is not read in a circle when nothing at all can be saved', async () => {
    await observer.close();
    const failed = vi.fn(), no = () => { throw new Error('No space'); };
    boot({ ...db.observations, record: no, postpone: no }, failed);
    make({ everyMinutes: 7 * 24 * 60 });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(read).toHaveBeenCalledTimes(1);
    await pass(7 * 24 * 60);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('never stops the start, the terms of others or the clock', async () => {
    const [strange, late, good] = [make({ title: 'Чужая' }), make({ title: 'Поздняя' }), make({ title: 'Хорошая', rule: { kind: 'changed' } })];
    await observer.idle();
    await observer.close();
    raw("UPDATE watches SET definition=json_set(definition,'$.subject.kind','future') WHERE id=?", strange.id);
    raw("UPDATE watches SET definition=json_set(definition,'$.expiresAt',?),expires_at=? WHERE id=?", new Date(start + minute).toISOString(), start + minute, late.id);
    const failed = vi.fn(), next = vi.fn(db.observations.next), no = () => { throw new Error('Damaged'); };
    boot({ ...db.observations, next, restore: no, expire: no }, failed);
    expect(failed).toHaveBeenCalled();
    instant += 2 * minute;
    observer.tick();
    next.mockClear();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(next.mock.calls.length).toBeLessThan(3);
    await pass(15, page('другое'));
    expect(hits).toMatchObject([{ watchId: good.id }]);
  });
});

it('reads again within one interval when the clock is moved back', async () => {
  const item = make();
  await observer.idle();
  instant -= 30 * 24 * 60 * minute;
  await pass(0);
  expect(state(item).nextAt).toBe(new Date(instant + 15 * minute).toISOString());
  await pass(15);
  expect(read).toHaveBeenCalledTimes(2);
});

it('tells the end even while the last card is not read', async () => {
  const item = make({ rule: { kind: 'changed' }, repeat: true });
  await observer.idle();
  await pass(15, page('раз'));
  await pass(15, page('два'));
  expect(hits).toHaveLength(1);
  instant += 15 * 24 * 60 * minute;
  observer.tick();
  expect(hits.map(hit => hit.expired)).toEqual([false, true]);
  expect(state(item).status).toBe('expired');
  expect(cards()).toHaveLength(2);
});
