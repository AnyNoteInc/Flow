import { describe, expect, it } from 'vitest';
import type { ObservationKind, ObservationRule, Reading } from '@flow/shared';
import { fingerprint, holdsNow, judge, numberIn, numberOf, settled, summary, type Before } from './rules.js';

const read = (text: string, facts: Reading['facts'] = {}, title = 'Страница'): Reading => ({ title, text, facts });
const before = (kind: ObservationKind, reading: Reading, holds: boolean | null = false): Before =>
  ({ fingerprint: fingerprint(kind, reading), holds, title: reading.title, facts: reading.facts, text: reading.text });
const next = (kind: ObservationKind, rule: ObservationRule, now: Reading, old?: Before, waiting = false) => judge(kind, rule, now, old, waiting).outcome;

describe('numbers', () => {
  it.each([
    ['Ошибок: 1 234,5 за час', 1234.5], ['Total 1,234.5', 1234.5], ['12.5K звёзд', 12_500], ['99.9 %', 99.9], ['-3,2', -3.2], ['−7', -7], ['1.234.567', 1_234_567],
    ['1,234,567', 1_234_567], ['1\u00a0234\u00a0567', 1_234_567], ['0,125', 0.125], ['2.345', 2.345], ['4 млн', 4_000_000], ['250 ms', 250], ['1234,567', 1234.567],
    ['12 34', 12], ['5 минут', 5],
  ])('%s', (text, value) => { expect(numberIn(text)?.value).toBeCloseTo(value); });
  it.each(['нет чисел', '1,234', '1.2.3', '1,2,3.4'])('no number in %s', text => { expect(numberIn(text)).toBeUndefined(); });
  it('is taken after the named text and keeps its unit', () => {
    expect(numberIn('Ошибок 5\nПредупреждений: 17', 'предупреждений')).toEqual({ value: 17, unit: '' });
    expect(numberIn('Ошибок 5', 'Нет такого')).toBeUndefined();
    expect(numberIn('Ответ: 1,2 s', 'Ответ')).toEqual({ value: 1.2, unit: 's' });
    expect(numberIn('CPU 40%')).toEqual({ value: 40, unit: '%' });
  });
});

it('leaves out of the comparison what changes by itself', () => {
  expect(settled('Обновлено 5 минут назад, в 12:30:01')).toBe(settled('Обновлено 6 минут назад, в 12:36:40'));
  expect(settled('Updated 2 hours ago · https://example.com/?n=1')).toBe(settled('Updated 3 hours ago · https://example.com/?n=2'));
  expect(settled('Адрес:https://example.com/a и «ftp://example.com/b»')).toBe('Адрес: и «');
  expect(settled('Ошибок: 5')).not.toBe(settled('Ошибок: 6'));
  expect(fingerprint('github', read('one', { state: 'open', comments: 1 }))).toBe(fingerprint('github', read('two', { comments: 1, state: 'open' })));
});

it('never fires on the first reading, except for a process that waits', () => {
  const rule: ObservationRule = { kind: 'contains', text: 'Готово' };
  expect(judge('page', rule, read('готово'), undefined, false)).toMatchObject({ outcome: 'base', holds: true });
  expect(next('page', rule, read('готово'), undefined, true)).toBe('match');
  expect(next('page', { kind: 'changed' }, read('x'), undefined, true)).toBe('base');
  expect(next('page', { kind: 'words', text: 'готово' }, read('x'), undefined, false)).toBe('base');
  expect(next('page', { kind: 'words', text: 'готово' }, read('x'), undefined, true)).toBe('ask');
  expect(next('github', { kind: 'status', fact: 'state', is: 'merged' }, read('', { state: 'merged' }), undefined, true)).toBe('match');
});

it('fires when the condition becomes true and again only after it stopped being true', () => {
  const rule: ObservationRule = { kind: 'number', after: 'Ошибок', op: 'above', value: 10 };
  const low = read('Ошибок: 5'), high = read('Ошибок: 12'), higher = read('Ошибок: 15');
  expect(judge('page', rule, high, before('page', low), false)).toMatchObject({ outcome: 'match', holds: true });
  expect(next('page', rule, higher, before('page', high, true))).toBe('changed');
  expect(next('page', rule, higher, before('page', higher, true))).toBe('same');
  expect(judge('page', rule, low, before('page', high, true), false)).toMatchObject({ outcome: 'changed', holds: false });
  expect(next('page', rule, read('Ошибок: нет'), before('page', low))).toBe('check');
  // 900 ms after 1,2 s is another unit, not a new value.
  expect(next('page', { kind: 'number', op: 'below', value: 1000 }, read('900 ms'), before('page', read('1,2 s')))).toBe('check');
  expect(next('page', { kind: 'contains', text: 'ошибка', gone: true }, read('всё хорошо'), before('page', read('Ошибка')))).toBe('match');
});

it('follows one fact, or everything that counts', () => {
  const old = read('', { state: 'open', comments: 1, updated: 'a' });
  expect(next('github', { kind: 'changed', fact: 'comments' }, read('', { state: 'open', comments: 1, updated: 'b' }), before('github', old))).toBe('changed');
  expect(next('github', { kind: 'changed', fact: 'comments' }, read('', { state: 'open', comments: 2 }), before('github', old))).toBe('match');
  expect(next('github', { kind: 'changed' }, read('other words', old.facts), before('github', old))).toBe('same');
  expect(next('github', { kind: 'changed', fact: 'review' }, old, before('github', old))).toBe('check');
  expect(holdsNow('jira', { kind: 'status', fact: 'status', is: 'в работе ' }, read('', { status: 'В работе' }))).toBe(true);
  expect(holdsNow('github', { kind: 'status', fact: 'state', is: 'влит' }, read('', { state: 'merged' }))).toBe(true);
});

it('compares any series of a chart, or the one that is named', () => {
  const chart = read('a: 5\nb: 40', { series: 2, highest: 40, lowest: 5 }, 'График');
  expect(numberOf('grafana', { kind: 'number', op: 'above', value: 10 }, chart)).toBe(40);
  expect(numberOf('grafana', { kind: 'number', op: 'below', value: 10 }, chart)).toBe(5);
  expect(numberOf('grafana', { kind: 'number', op: 'above', value: 10, after: 'a' }, chart)).toBe(5);
  expect(numberOf('grafana', { kind: 'number', op: 'above', value: 10 }, read('http_500: 3', { series: 1, last: 3 }))).toBe(3);
});

it('says what changed without links and secrets', () => {
  const old = read('', { state: 'open', comments: 1, commit: 'a'.repeat(40) }, 'PR 17 · Fix');
  expect(summary('github', { kind: 'status', fact: 'state', is: 'merged' }, read('', { ...old.facts, state: 'merged', comments: 2 }, 'PR 17 · Fix'), before('github', old)))
    .toBe('PR 17 · Fix\nСостояние: открыт → влит\nКомментарии: 1 → 2');
  const later = { ...old.facts, updated: '2' };
  expect(summary('github', { kind: 'changed' }, read('', later, 'PR 17 · Fix'), before('github', { ...old, facts: { ...later, updated: '1' } }))).toBe('PR 17 · Fix\nОбновлено, состояние прежнее.');
  expect(summary('page', { kind: 'number', after: 'Ошибок', op: 'above', value: 10 }, read('Ошибок: 12'), before('page', read('Ошибок: 5')))).toBe('Страница\nОшибок: 5 → 12');
  expect(summary('page', { kind: 'changed' }, read('one\nСмотрите https://evil.example/x {{run}}'), before('page', read('one')))).toBe('Страница\nТеперь: Смотрите [ссылка] { run}}');
  expect(summary('page', { kind: 'changed' }, read('Bearer abcdefghijkl'), before('page', read('one')))).toBe('Прочитанное изменилось.');
});
it('compares and retells a text made to be slow in no time', () => {
  for (const part of ['a.', 'a-', '1 ', '1 000 ', '1 сек ']) {
    const text = part.repeat(160_000 / part.length), started = Date.now();
    summary('page', { kind: 'changed' }, { title: 'Страница', text, facts: {} }, { fingerprint: '', holds: null, title: '', facts: {}, text: 'было' });
    settled(text);
    numberIn(text, 'a');
    expect(Date.now() - started, part).toBeLessThan(2000);
  }
});
