import { expect, it, vi } from 'vitest';
import { templateGraph, type RunSummary } from '@flow/shared';
import { noteTexts, proposeResult } from './run-result';

const run = { id: 'run', workflowId: 'day' } as RunSummary;
const plan = { graph: templateGraph('day', 'day'), revision: 1, digest: 'c'.repeat(64) } as never;
function fixture(options: { capacity?: boolean; outcomes?: string[]; step?: null } = {}) {
  const outcomes = [...options.outcomes ?? []];
  const propose = vi.fn<(proposal: object, reason: string) => string>(() => outcomes.shift() ?? 'pending');
  const session = { cards: vi.fn(() => []), propose, index: { inbox: { hasCapacity: () => options.capacity ?? true } } };
  const db = { runs: { activeStep: () => options.step === null ? undefined : { id: 'step' } } };
  return { propose, offer: (report: string, memories: object = { session: () => session }) => proposeResult(db as never, memories as never, run, plan, report) };
}

it('offers the result of a run as a note of its process that came from outside', () => {
  const { propose, offer } = fixture();
  expect(offer('Сделать отчёт.\n\nПозвонить Вере.')).toBe('Заметка ждёт решения во «Входящих».');
  expect(propose.mock.calls).toEqual([[{ scope: { kind: 'workflow', key: 'day' }, category: 'fact', text: 'Сделать отчёт. Позвонить Вере.', by: 'analyst',
    source: { kind: 'step', id: 'run', step: 'step', external: 'yes', internal: false } }, expect.stringContaining('Проверьте')]]);
});

it('splits a long report into two notes at a space and keeps the order', () => {
  const words = 'слово '.repeat(320).trim(), texts = noteTexts(words);
  expect(texts).toHaveLength(2);
  expect(texts.every(text => text.length <= 1200 && !text.startsWith(' ') && !text.endsWith(' '))).toBe(true);
  expect(texts.join(' ')).toBe(words);
  expect(noteTexts('я'.repeat(2000)).map(text => text.length)).toEqual([1200, 800]);
});

it('never fails the run: says why there is no note', () => {
  expect(fixture({ capacity: false }).offer('Итог')).toContain('слишком много неразобранных');
  expect(fixture({ outcomes: ['duplicate'] }).offer('Итог')).toBe('Такая заметка уже есть.');
  expect(fixture({ step: null }).offer('Итог')).toContain('не предложена');
  expect(fixture().offer('  \n ')).toContain('не предложена');
  expect(fixture().offer('Итог', { session() { throw new Error('locked'); } })).toContain('память сейчас недоступна');
});
