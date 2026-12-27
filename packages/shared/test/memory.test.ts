import { expect, it } from 'vitest';
import { memoryBatch, memoryBatchDecision, memoryDocument, memoryEntry, memoryPacket, memoryScope, memoryToolInputs, addMemory, processMemorySettings, defaultProcessMemory } from '../src/index.js';

const base = { id: 'm-0142', scope: { kind: 'workflow', key: 'digest' }, by: 'analyst', category: 'fact',
  source: { kind: 'run', id: 'PAY-241', external: 'no', internal: false },
  text: 'Использовать последний срок.', confirmedAt: new Date().toISOString(), confirmedBy: 'user', pinned: false, expiresAt: null };
it('addresses exactly seven areas without accepting filenames, owners or extra fields', () => {
  for (const kind of ['user', 'people', 'agent', 'workflow', 'repo', 'team', 'topic']) {
    const scope = ['user', 'people'].includes(kind) ? { kind } : { kind, key: 'example' };
    expect(memoryEntry.parse({ ...base, scope }).scope).toEqual(scope);
  }
  for (const scope of [{ kind: 'user', key: 'foo' }, { kind: 'global' }, { kind: 'team' },
    ...['../secrets', 'file.md', 'A', '/root', 'x\\y', 'con', 'constructor'].map(key => ({ kind: 'repo', key }))])
    expect(memoryScope.safeParse(scope).success).toBe(false);
  for (const patch of [{ owner: 'a'.repeat(64) }, { path: 'user.md' }, { id: 'm-../a' }, { by: '../root' },
    { source: { ...base.source, id: '../secret' } }, { text: 'a <!-- id:m-23 -->' }, { text: 'password=unsafe' },
    { text: 'one\ntwo' }, { expiresAt: 100 }]) expect(memoryEntry.safeParse({ ...base, ...patch }).success).toBe(false);
});
it('prevents mismatched documents, duplicate notes and automated acceptance of external material', () => {
  for (const entries of [[base, base], [{ ...base, scope: { kind: 'people' } }]]) {
    expect(memoryDocument.safeParse({ scope: base.scope, entries, revision: 'f'.repeat(64) }).success).toBe(false);
  }
  for (const external of ['yes', 'unknown']) expect(memoryEntry.safeParse({ ...base, confirmedBy: 'rule',
    source: { ...base.source, external } }).success).toBe(false);
  for (const patch of [{ budget: -1 }, { automatic: ['people'] }, { automatic: ['repo', 'repo'] }, { hour: 24 }])
    expect(processMemorySettings.safeParse({ ...defaultProcessMemory, ...patch }).success).toBe(false);
});

it('lets a matter have a title, and gives its notes to no process', () => {
  const scope = { kind: 'topic', key: 'pochta' }, note = { ...base, scope }, revision = 'f'.repeat(64);
  expect(memoryDocument.parse({ scope, title: 'Почта', entries: [note], revision }).title).toBe('Почта');
  expect(memoryDocument.safeParse({ scope: base.scope, title: 'Почта', entries: [base], revision }).success).toBe(false);
  for (const title of ['', ' Почта', 'я'.repeat(81), '«»', 'а\nб', '<!-- x']) expect(memoryDocument.safeParse({ scope, title, entries: [], revision }).success).toBe(false);
  const packet = (kind: string) => memoryPacket.safeParse([{ id: note.id, revision, text: note.text, source: note.source, scope: { kind, key: 'digest' } }]).success;
  expect([packet('workflow'), packet('topic')]).toEqual([true, false]);
  // A rule never accepts a note of a matter, whatever its source says.
  expect(memoryEntry.safeParse({ ...note, by: 'engine', confirmedBy: 'rule', source: { kind: 'step', id: '221430c4-1840-4a22-89c8-dfe650537bf4',
    step: 'b949d2c7-8020-41b8-a9c5-79e2b7511285', external: 'no', internal: false } }).success).toBe(false);
});

it('takes one decision for a whole card, and only names or identifiers for a place', () => {
  const id = '221430c4-1840-4a22-89c8-dfe650537bf4', digest = 'a'.repeat(64), items = [{ id: 'm-1', text: 'Раз.' }, { id: 'm-2', text: 'Два.' }];
  const card = { id, version: 1, digest, createdAt: base.confirmedAt, scope: { kind: 'topic', key: 'pochta' }, title: 'Почта', by: 'chat',
    source: { kind: 'chat', id, session: id, external: 'yes', internal: false }, expiresAt: null, items };
  expect(memoryBatch.safeParse(card).success).toBe(true);
  for (const patch of [{ items: [] }, { items: [items[0], items[0]] }, { scope: { kind: 'user' } }, { path: 'topics/pochta.md' }])
    expect(memoryBatch.safeParse({ ...card, ...patch }).success).toBe(false);
  const decision = (patch: object) => memoryBatchDecision.safeParse({ id, version: 1, digest, ...patch }).success;
  expect([decision({ decision: 'approve' }), decision({ decision: 'approve', items }), decision({ decision: 'reject', items }), decision({ decision: 'approve', items: [] })])
    .toEqual([true, true, false, false]);
  const target = (value: object) => addMemory.safeParse({ generation: 1, text: 'Текст', target: value }).success;
  expect([target({ kind: 'topic', title: 'Отпуск' }), target({ kind: 'topic', key: 'otpusk' }), target({ kind: 'topic', key: '../x' }), target({ kind: 'repo', title: 'x' })])
    .toEqual([true, true, false, false]);
  const { memory_save: save, memory_get: get } = memoryToolInputs;
  expect(save.safeParse({ topic: 'Почта', items: Array(20).fill('Письмо.') }).success).toBe(true);
  for (const input of [{ items: Array(21).fill('Письмо.') }, { items: [] }, { until: 'завтра' }, { scope: 'user' }])
    expect(save.safeParse({ topic: 'Почта', items: ['Письмо.'], ...input }).success).toBe(false);
  expect(get.safeParse({ ids: Array.from({ length: 9 }, (_, i) => 'm-' + i) }).success).toBe(false);
});

it('requires a local diagnostic for rule receipts across origins, data classes and scopes', () => {
  const source = { kind: 'step', id: '221430c4-1840-4a22-89c8-dfe650537bf4', step: 'b949d2c7-8020-41b8-a9c5-79e2b7511285',
    external: 'no', repo: 'billing-api', internal: false };
  const allowed = (patch: object = {}, data: object = {}) => memoryEntry.safeParse({
    ...base, by: 'engine', confirmedBy: 'rule', ...patch, source: { ...source, ...data },
  }).success;
  for (const kind of ['repo', 'agent', 'workflow']) {
    const scope = { kind, key: 'billing-api' };
    expect(allowed({ scope })).toBe(true);
    for (const category of ['preference', 'lesson']) expect(allowed({ scope, category })).toBe(false);
    for (const external of ['unknown', 'yes']) expect(allowed({ scope }, { external })).toBe(false);
    for (const kind of ['run', 'chat', 'mail', 'cleanup', 'inbox', 'log', 'file']) expect(allowed({ scope }, { kind })).toBe(false);
    for (const by of ['user', 'analyst', 'developer', 'reviewer']) expect(allowed({ scope, by })).toBe(false);
    for (const meta of [{ internal: true }, { step: undefined }, { id: 'PAY-241' }, { seq: 3 }])
      expect(allowed({ scope }, meta)).toBe(false);
  }
  for (const scope of [{ kind: 'user' }, { kind: 'people' }, { kind: 'team', key: 'billing-api' }, { kind: 'repo', key: 'other' }])
    expect(allowed({ scope })).toBe(false);
});
