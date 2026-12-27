import { expect, it } from 'vitest';
import { indexedMemory, type MemoryEntry } from '@flow/shared';
import { cleanupFindings } from './cleanup.js';

const time = Date.parse('2026-11-17T12:00:00Z');
const stamp = (days: number) => new Date(time - days * 86_400_000).toISOString();
function row(id: string, text: string, patch: Partial<MemoryEntry> = {}, used: number | null = null) {
  return indexedMemory.parse({
    entry: { id: 'm-' + id, text, scope: { kind: 'workflow', key: 'pay' }, category: 'fact', confirmedAt: stamp(100),
      source: { kind: 'file', id: 'test', internal: false, external: 'unknown' }, by: 'user', confirmedBy: 'user',
      expiresAt: null, pinned: false, ...patch },
    revision: 'a'.repeat(64), lastUsed: used === null ? null : stamp(used), lastRun: null,
  });
}
it('retains pins and valid copies, considers actual usage, recognizes contradictions and ages', () => {
  const rows = [
    row('old', 'Указать срок.', { pinned: true, expiresAt: stamp(5) }),
    row('current', 'Указать срок.'),
    row('pin', 'Повторять тест.', { pinned: true }),
    row('double', 'ПОВТОРЯТЬ  тест', { confirmedAt: stamp(1) }),
    row('yes', 'Проверять оплату.', { confirmedAt: stamp(10) }),
    row('no', 'Не проверять оплату.'),
    row('timeout', 'Лимит: 30', { pinned: true }),
    row('other', 'Лимит: 15'),
    row('expired', 'Завершить.', { expiresAt: stamp(0) }),
    row('stale', 'Починить проверку.', {}, 90),
    row('never', 'Нет данных.', { confirmedAt: stamp(600) }),
    row('used', 'Использовали.', {}, 89),
  ];
  const found = cleanupFindings(rows, time);
  expect(found.map(item => [item.issue, item.item.entry.id, item.keep?.entry.id])).toEqual([
    ['duplicate', 'm-double', 'm-pin'], ['conflict', 'm-no', 'm-yes'], ['conflict', 'm-other', 'm-timeout'],
    ['expired', 'm-expired', undefined], ['unused', 'm-stale', undefined],
  ]);
});
it('never compares records of different projects, files or categories, or proposes changes to protected scopes', () => {
  const text = 'Проверять сумму.';
  const source = { kind: 'file' as const, id: 'test', internal: false, external: 'no' as const };
  const input = [
    row('a', text, { source: { ...source, repo: 'a' } }),
    row('b', text, { source: { ...source, repo: 'b' } }),
    row('internal', text, { source: { ...source, internal: true, repo: 'a' }, expiresAt: stamp(1) }),
    row('c', text), row('d', text, { category: 'preference' }),
    row('e', text, { scope: { kind: 'people' }, expiresAt: stamp(1) }),
    row('f', text, { scope: { kind: 'team', key: 'abc' }, expiresAt: stamp(1) }),
    row('g', text, { scope: { kind: 'user' } }),
    row('h', 'Сумма 400 рублей.'), row('i', 'Сумма 450 рублей.'),
  ];
  expect(cleanupFindings(input, time)).toEqual([]);
});
it('reads the notes of a matter as a record of what happened, not as rules that contradict each other', () => {
  const chronicle = (patch: Partial<MemoryEntry>) => [row('new', 'Проект Альфа: готово', { ...patch, confirmedAt: stamp(1) }), row('old', 'Проект Альфа: начали', patch)];
  expect(cleanupFindings(chronicle({}), time)).toHaveLength(1);
  expect(cleanupFindings(chronicle({ by: 'mail-reviewer' }), time)).toEqual([]);
  const topic = { scope: { kind: 'topic' as const, key: 'pochta' } };
  expect(cleanupFindings(chronicle(topic), time)).toEqual([]);
  expect(cleanupFindings([...chronicle(topic), row('late', 'Билеты.', { ...topic, expiresAt: stamp(1) })], time)).toMatchObject([{ issue: 'expired' }]);
});
