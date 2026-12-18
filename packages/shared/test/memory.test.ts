import { expect, it } from 'vitest';
import { memoryDocument, memoryEntry, memoryScope, processMemorySettings, defaultProcessMemory } from '../src/index.js';

const base = { id: 'm-0142', scope: { kind: 'workflow', key: 'digest' }, by: 'analyst', category: 'fact',
  source: { kind: 'run', id: 'PAY-241', external: 'no', internal: false },
  text: 'Использовать последний срок.', confirmedAt: new Date().toISOString(), confirmedBy: 'user', pinned: false, expiresAt: null };
it('addresses exactly six areas without accepting filenames, owners or extra fields', () => {
  for (const kind of ['user', 'people', 'agent', 'workflow', 'repo', 'team']) {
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
