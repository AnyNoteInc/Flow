import { expect, it } from 'vitest';
import { indexedMemory, type MemoryScope } from '@flow/shared';
import { selectContext } from './context.js';

const task = { workflow: 'digest', role: 'developer', repo: 'billing-api', title: 'Повторный запрос', budget: 4096, now: Date.now() };
const row = (key: string, scope: MemoryScope, extra = {}) => indexedMemory.parse({
  entry: { scope, id: 'm-' + key, confirmedBy: 'user', confirmedAt: new Date().toISOString(),
    by: 'user', pinned: true, text: 'Повторный запрос', source: { kind: 'step', id: 'test', external: 'yes', internal: false },
    expiresAt: null, category: 'lesson', ...extra }, lastRun: null, lastUsed: null, revision: 'a'.repeat(64),
});
it('filters first, then ranks pins and relevant notes stably within the serialized limit', () => {
  const user = { kind: 'user' } as const;
  const data = [
    row('m', user, { pinned: false }), row('s', { kind: 'workflow', key: 'digest' }),
    row('a', { kind: 'agent', key: 'reviewer' }), row('r', { kind: 'repo', key: 'other' }),
    row('n', user, { text: 'Не связано.', pinned: false }), row('p', { kind: 'people' }), row('t', { kind: 'topic', key: 'digest' }),
    row('z', user, { source: { kind: 'mail', id: 'id', external: 'yes', repo: 'billing-api', internal: true } }),
    row('f', user, { source: { kind: 'run', id: 'id', external: 'yes', repo: 'other', internal: false } }),
    row('x', user, { expiresAt: new Date(task.now).toISOString() }),
  ];
  const selected = selectContext(data, task);
  expect(selected.map(note => note.id)).toEqual(['m-s', 'm-m']);
  expect(selectContext(data.toReversed(), task)).toEqual(selected);
  expect(selectContext(data, { ...task, budget: 0 })).toEqual([]);
  expect(selectContext(data, { ...task, budget: JSON.stringify(selected.slice(0, 1)).length })).toEqual(selected.slice(0, 1));
});
