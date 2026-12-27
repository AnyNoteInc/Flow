import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import type { MemoryCard } from '@flow/shared';
import { processMemories } from './process-memory';
import { weeklyMemoryCleanup } from './memory-cleanup';

const initial = Date.parse('2026-12-18T12:00Z');
const deadline = Date.parse('2026-12-21T09:00Z');
const week = 7 * 86400000;
const heading = '---\nscope: workflow\nworkflow: weekly\n---\n\n';
const line = (id: string, flags = '', text = 'Сверять суммы.') =>
  '- ' + text + ' <!-- id:m-' + id + ' src:file/guide by:user ok:file 2026-11-01' + flags + ' -->\n';
const command = ({ id, version, digest }: MemoryCard) => ({ id, version, digest, decision: 'approve' as const });
let db: Storage, home: string, file: string, now: number;
beforeEach(async () => {
  now = initial;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  home = mkdtempSync(join(tmpdir(), 'flow-cleanup-'));
  for (const dir of ['state', 'backups', 'memory/agents', 'memory/repos', 'memory/workflows']) mkdirSync(join(home, dir), { recursive: true });
  file = join(home, 'memory/workflows/weekly.md');
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

function fixture(raw = line('first', ' pin:1') + line('second')) {
  let session: string = randomUUID();
  let zone = 'UTC';
  const sessionId = () => session;
  const redactor = createRedactor();
  const changed = vi.fn();
  const memories = processMemories(home, db, { owner: () => 'a'.repeat(64), sessionId }, redactor, { query: vi.fn() }, changed);
  const flow = memories.session();
  const failed = vi.fn();
  const job = weeklyMemoryCleanup({ memories, sessionId, changed, failed, zone: () => zone });
  writeFileSync(file, heading + raw);
  expect(job.tick(now)).toBe(deadline);
  const tick = (at = deadline) => job.tick(now = at);
  return { flow, job, tick, failed, changed, signOut() { session = ''; },
    setZone(value: string) { zone = value; } };
}

it('catches up once after multiple weeks, gives a plain reason and does not re-create a rejected item', () => {
  const f = fixture();
  expect(f.tick(deadline + 3 * week)).toBe(deadline + 4 * week);
  expect(f.tick(deadline + 3 * week)).toBe(deadline + 4 * week);
  const [card, ...more] = f.flow.cards();
  expect(more).toEqual([]);
  expect(card).toMatchObject({ reason: 'В этой области есть такая же заметка. Одной достаточно.',
    target: { id: 'm-second', keep: { id: 'm-first' }, issue: 'duplicate' } });
  expect(f.flow.decide({ ...command(card!), decision: 'reject' })).toBe('rejected');
  f.tick(deadline + 4 * week);
  expect(f.flow.cards()).toEqual([]);
  expect(readFileSync(file, 'utf8')).toContain('m-second');
});

it.each(['edit', 'pin', 'forget', 'keep', 'stale-clock', 'expired-keep', 'new-usage'])(
  'keeps stale cleanup from changing a file after %s', cause => {
    const f = fixture(cause === 'new-usage' ? line('second') : cause === 'stale-clock' ?
      line('second', ' until:2026-12-20T00:00:00.000Z') : cause === 'expired-keep' ?
      line('first', ' pin:1 until:2026-12-22T00:00:00.000Z') + line('second') : undefined);
    function markUsed() {
      const { revision } = f.flow.library.list()[0]!;
      f.flow.index.record([{ revision, id: 'm-second', thread: randomUUID(), run: randomUUID() }]);
    }
    if (cause === 'new-usage') { now -= 14 * week; markUsed(); }
    f.tick();
    const card = f.flow.cards()[0]!;
    const action = command(card);
    const revision = card.fileRevision!;
    if (cause === 'edit') writeFileSync(file, heading + line('second', '', 'Новые условия.'));
    if (cause === 'pin') expect(f.flow.change({ id: 'm-second', revision, text: card.target!.before, pinned: true, expiresAt: null }).ok).toBe(true);
    if (cause === 'stale-clock') now = initial;
    if (cause === 'expired-keep' || cause === 'new-usage') {
      // Simulate an interruption between the approval and the rename.
      f.flow.index.inbox.decide(action, revision);
      if (cause === 'expired-keep') now += week;
      else markUsed();
    }
    if (cause === 'forget' || cause === 'keep') {
      f.flow.change({ id: cause === 'forget' ? 'm-second' : 'm-first', revision });
      expect(f.flow.index.inbox.list()).toEqual([]);
    }
    const before = readFileSync(file, 'utf8');
    if (['keep', 'forget', 'pin'].includes(cause)) expect(() => f.flow.decide(action)).toThrow();
    else expect(f.flow.decide(action)).toBe('conflict');
    expect(f.flow.cards()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toEqual(before);
  });

it.each(['first', 'second'])('allows only a separately reviewed correction and preserves external context on %s', external => {
  const origin = (id: string) => id === external ? ' external:yes' : ' external:no';
  const f = fixture(line('first', origin('first') + ' pin:1', 'Использовать отчёт.') +
    line('second', origin('second'), 'Не использовать отчёт.'));
  f.tick();
  const card = f.flow.cards()[0]!;
  expect(card.target?.issue).toBe('conflict');
  expect(f.flow.decide({ ...command(card), decision: 'edit', text: 'Сверить источник отчёта.' })).toBe('pending');
  expect(() => f.flow.decide(command(card))).toThrow();
  const edited = f.flow.cards()[0]!;
  expect(edited.target?.operation).toBe('replace');
  expect(f.flow.decide(command(edited))).toBe('accepted');
  expect(f.flow.index.get('m-second').entry).toMatchObject({ text: 'Сверить источник отчёта.',
    confirmedBy: 'user', source: { kind: 'cleanup', external: 'yes' } });
});

it('does nothing while nobody is signed in or the check is off, and tries again an hour after a failure', () => {
  const f = fixture();
  f.signOut();
  expect(f.tick()).toBeUndefined();
  now = initial;
  const g = fixture();
  vi.spyOn(g.flow.index, 'completeCleanup').mockImplementationOnce(() => { throw new Error('Busy'); });
  expect(g.tick()).toBe(deadline + 3_600_000);
  expect(g.failed).toHaveBeenCalledOnce();
  expect(g.tick(deadline + 60_000)).toBe(deadline + 3_600_000);
  expect(g.flow.cards()).toEqual([]);
  g.tick(deadline + 3_600_000);
  expect(g.flow.cards()).toHaveLength(1);
  g.flow.index.configure({ ...g.flow.index.settings(), cleanup: false });
  g.changed.mockClear();
  expect(g.tick(deadline + week)).toBeUndefined();
  expect(g.changed).not.toHaveBeenCalled();
});

it('works outside the test profile, with notes of a matter too, and leaves a closed repository alone', async () => {
  db.close();
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  mkdirSync(join(home, 'memory/topics'));
  writeFileSync(join(home, 'memory/topics/pochta.md'), '---\nscope: topic\ntopic: pochta\ntitle: Почта\n---\n' +
    line('late', ' until:2026-12-20T00:00:00.000Z', 'Ответить до субботы.'));
  writeFileSync(join(home, 'memory/repos/closed.md'), line('a') + line('b'));
  const f = fixture();
  f.tick();
  expect(f.failed).not.toHaveBeenCalled();
  expect(f.flow.cards().map(card => [card.target?.id, card.reason])).toEqual(expect.arrayContaining([
    ['m-second', 'В этой области есть такая же заметка. Одной достаточно.'], ['m-late', 'Срок заметки прошёл.']]));
  expect(f.flow.cards()).toHaveLength(2);
});

it.each([
  ['America/Los_Angeles', '2026-12-21T17:00Z'],
  ['Asia/Kathmandu', '2026-12-28T03:15Z'],
  ['Pacific/Kiritimati', '2026-12-27T19:00Z'],
])('replans for local Monday at 09:00 after the time zone changed to %s', (zone, next) => {
  const f = fixture();
  f.setZone(zone);
  const target = Date.parse(next);
  expect(f.tick()).toBe(target);
  expect(f.tick(target - 1)).toBe(target);
  expect(f.flow.cards()).toEqual([]);
  f.tick(target);
  expect(f.tick(target)).toBe(target + week);
  expect(f.flow.cards()).toHaveLength(1);
  expect(f.failed).not.toHaveBeenCalled();
});

it.each([
  [2, '2027-03-14T07:00Z', '2027-03-21T06:00Z'],
  [1, '2027-11-07T05:00Z', '2027-11-14T06:00Z'],
] as const)('handles a missing or repeated Sunday hour %i once per cleanup period', (hour, first, second) => {
  const f = fixture();
  f.setZone('America/New_York');
  f.flow.index.configure({ ...f.flow.index.settings(), weekday: 7, hour });
  const target = Date.parse(first);
  now = target - 86400000;
  expect(f.job.tick(now)).toBe(target);
  f.tick(target);
  f.tick(target + 3600000);
  expect(f.job.tick(now)).toBe(Date.parse(second));
  expect(f.flow.cards()).toHaveLength(1);
});
