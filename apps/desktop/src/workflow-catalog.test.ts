import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { dailyMailGraph, summaryGraph, withoutRemovedSteps } from '@flow/shared';
import { graphDigest } from '@flow/config';
import { oldConversation } from './test-conversation';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';

const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
const id = 'morning-digest';
const graph = summaryGraph(id, 'billing-api', 'billing');
let home: string;
let file: string;
let db: Storage;
let catalog: WorkflowCatalog;
const redactor = createRedactor();
async function open() {
  db = await openStorage(home, { mode: 'replay', migrationsFolder });
  catalog = workflowCatalog(home, db.graphs, redactor);
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-catalog-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(home, folder));
  file = join(home, 'workflows', id + '.draft.json');
  await open();
});
afterEach(() => { db.close(); rmSync(home, { force: true, recursive: true }); });

it('saves complete drafts, detects stale writes, and restores from durable history without activation', async () => {
  const first = catalog.save({ graph, expected: null });
  const expected = { revision: first.revision, digest: first.digest };
  const edited = { ...graph, name: 'Новая сводка' };
  const next = catalog.save({ graph: edited, expected });
  expect(() => catalog.save({ graph, expected })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  const bytes = readFileSync(file, 'utf8');
  expect(() => catalog.save({ graph: { ...graph, nodes: [] }, expected: null })).toThrow();
  expect(readFileSync(file, 'utf8')).toEqual(bytes);
  db.close();
  await open();
  expect(catalog.get(id).changes.map(c => c.revision)).toEqual([2, 1]);
  const restored = catalog.restore({ id, revision: first.revision, expected: { revision: next.revision, digest: next.digest } });
  expect(restored).toMatchObject({ revision: 3, graph, digest: first.digest });
  expect(catalog.get(id)).toMatchObject({ published: null, applied: null, conflict: false });
  expect(catalog.get(id).changes[0]?.actor.tool).toBe('restore');
});

it('does not overwrite or activate an externally edited file and rejects a link or a replaced root', () => {
  const { revision, digest } = catalog.save({ graph, expected: null });
  writeFileSync(file, JSON.stringify({ ...graph, name: 'Правка файла' }));
  expect(() => catalog.save({ graph, expected: { revision, digest } })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  expect(catalog.get(id).changes[0]?.actor.by).toBe('file');
  const active = join(home, 'workflows', id + '.json');
  writeFileSync(active, JSON.stringify(graph));
  expect(catalog.get(id)).toMatchObject({ conflict: true, published: null });
  writeFileSync(file, '{');
  expect(catalog.summary(id).state).toBe('invalid');
  unlinkSync(file);
  symlinkSync(active, file);
  expect(() => catalog.get(id)).toThrow();
  renameSync(join(home, 'workflows'), join(home, 'prior'));
  mkdirSync(join(home, 'workflows'));
  expect(() => catalog.list()).toThrow();
});

it('checks approved files again after restart and reconstructs only matching history after a reset', async () => {
  const first = catalog.save({ graph, expected: null });
  catalog.files.write(graph, false, null);
  db.graphs.apply(id, { revision: first.revision, digest: first.digest }, 'active');
  db.close();
  rmSync(join(home, 'state'), { recursive: true });
  mkdirSync(join(home, 'state'));
  await open();
  expect(catalog.get(id).published).toEqual(first);
  expect(catalog.version(id, first.revision)).toEqual(first);
  const approved = join(home, 'workflows', id + '.json');
  writeFileSync(approved, JSON.stringify({ ...graph, name: 'Подмена' }));
  expect(catalog.get(id)).toMatchObject({ conflict: true, published: null });
  expect(catalog.version(id, first.revision)).toEqual(first);
});

it('does not persist a protected literal in a document or its change history', () => {
  const canary = 'unique synthetic credential 1234';
  redactor.protect(canary);
  expect(() => catalog.save({ graph: { ...graph, name: canary }, expected: null })).toThrow('Sensitive');
  expect(catalog.list()).toEqual([]);
  expect(db.graphs.history(id)).toEqual([]);
});


it('lists deleted drafts and permits restoring a broken regular file only after confirming its current hash', async () => {
  catalog.save({ graph, expected: null });
  db.close();
  writeFileSync(file, '{');
  await open();
  const { damagedDraft, changes } = catalog.get(id);
  expect(damagedDraft).toHaveLength(64);
  expect(changes).toHaveLength(1);
  expect(() => catalog.save({ graph, expected: null })).toThrow();
  writeFileSync(file, '{{');
  expect(() => catalog.restore({ id, revision: 1, expected: null, damagedDraft })).toThrow();
  expect(catalog.restore({ id, revision: 1, expected: null, damagedDraft: catalog.get(id).damagedDraft }).revision).toBe(2);
  unlinkSync(file);
  expect(catalog.list()[0]).toMatchObject({ id, state: 'invalid' });
  expect(catalog.restore({ id, revision: 1, expected: null }).revision).toBe(3);
});


it('reconciles an interrupted write only if the on-disk bytes match the recorded intent', async () => {
  const { graphDigest } = await import('@flow/config');
  const actor = { by: 'thread' as const, tool: 'update', origin: crypto.randomUUID() };
  const first = { graph, revision: 1, digest: graphDigest(graph) };
  expect(() => db.graphs.remember(first, actor, () => {
    catalog.files.write(graph, true, null);
    throw new Error('After rename');
  })).toThrow('After rename');
  db.close();
  await open();
  expect(catalog.get(id).changes[0]).toMatchObject({ actor, revision: 1, digest: first.digest });
  const next = { ...graph, name: 'Другая версия' };
  expect(() => db.graphs.remember({ graph: next, revision: 2, digest: graphDigest(next) }, actor,
    () => { throw new Error('Before rename'); })).toThrow('Before rename');
  writeFileSync(file, JSON.stringify({ ...graph, name: 'Ручная правка' }));
  expect(catalog.get(id).changes[0]?.actor.by).toBe('file');
});

it('keeps a process memory switch in the draft file and its history (S6-14)', async () => {
  const first = catalog.save({ graph, expected: null });
  const off = catalog.save({ graph: { ...graph, memory: false }, expected: { revision: first.revision, digest: first.digest } });
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ memory: false });
  db.close();
  await open();
  expect(catalog.version(id, off.revision).graph.memory).toBe(false);
  expect(catalog.version(id, first.revision).graph).not.toHaveProperty('memory');
});

// S8-03: a process of the removed channels opens and explains itself; only the version without them can be saved.
it('reads an old conversation process from its file, refuses to save it and accepts it without the removed steps', () => {
  const old = oldConversation();
  const revision = { revision: 1, digest: graphDigest(old) };
  db.graphs.remember({ ...revision, graph: old }, { by: 'user', tool: 'edit' }, () => catalog.files.write(old, false, null));
  db.graphs.apply(old.id, revision, 'active');
  expect(catalog.get(old.id)).toMatchObject({ published: { graph: old }, applied: { status: 'active' }, conflict: false });
  expect(() => catalog.save({ graph: { ...old, name: 'Другое имя' }, expected: null })).toThrow('Removed steps');
  expect(() => catalog.restore({ id: old.id, revision: 1, expected: null })).toThrow('Removed steps');
  const repaired = catalog.save({ graph: withoutRemovedSteps(old, false), expected: null });
  expect(catalog.get(old.id)).toMatchObject({ draft: repaired, published: { graph: old } });
});

// S8-04: the released app has lost the blocks of company systems, the training profile has not.
it('refuses a process of company systems in the released app and copies it without them', async () => {
  const revision = { revision: 1, digest: graphDigest(graph) };
  expect(catalog.removed(graph)).toBe(false);
  expect(catalog.create({ kind: 'copy', id: catalog.save({ graph, expected: null }).graph.id }).graph.nodes).toEqual(graph.nodes);
  db.close();
  db = await openStorage(home, { mode: 'live', migrationsFolder });
  catalog = workflowCatalog(home, db.graphs, redactor);
  db.graphs.remember({ ...revision, graph }, { by: 'user', tool: 'edit' }, () => {});
  expect(catalog.get(id).draft).toMatchObject({ graph });
  expect(catalog.removed(graph)).toBe(true);
  expect(() => catalog.save({ graph: { ...graph, name: 'Другое имя' }, expected: revision })).toThrow('Removed steps');
  const copy = catalog.create({ kind: 'copy', id }).graph;
  expect(copy.nodes.map(node => node.type)).toEqual(['agent', 'draft']);
  expect(catalog.removed(copy)).toBe(false);
});

it('keeps the saves of one editing session as one version until something names it', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-26T10:00:00Z'));
  try {
    const at = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
    const type = (name: string, expected: { revision: number; digest: string } | null, autosave: boolean = true) =>
      at(catalog.save({ graph: { ...graph, name }, expected, ...autosave && { autosave: true as const } }));
    const manual = type('Сводка', null, false);
    let draft = type('Сводка у', manual);
    // A save made by the person is a version of its own.
    expect(draft.revision).toBe(2);
    const stale = draft;
    draft = type('Сводка утром', draft);
    expect(draft).toMatchObject({ revision: 2 });
    expect(draft.digest).not.toBe(stale.digest);
    expect(() => type('Из другого окна', stale)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(catalog.get(id).changes.map(({ revision, summary }) => [revision, summary])).toEqual([[2, expect.stringContaining('Сводка утром')], [1, expect.anything()]]);
    expect(catalog.version(id, 2).graph.name).toBe('Сводка утром');

    // A check holds its version: the next save starts another.
    db.graphs.recordTest({ id, version: draft, testId: randomUUID(), ok: true, finishedAt: new Date().toISOString(), executionId: '1',
      fixture: 'b'.repeat(64), steps: graph.nodes.map(node => node.id), sent: 0, events: 3, channel: 'billing', summary: '3 ошибки' });
    const tested = draft;
    draft = type('Сводка вечером', draft);
    expect(draft.revision).toBe(3);
    expect(catalog.version(id, 2)).toMatchObject(tested);

    now.mockReturnValue(Date.parse('2026-12-26T10:09:59Z'));
    expect(type('Сводка ночью', draft).revision).toBe(3);
    draft = at(catalog.get(id).draft!);
    now.mockReturnValue(Date.parse('2026-12-26T10:10:00Z'));
    draft = type('Сводка в полночь', draft);
    expect(draft.revision).toBe(4);
    expect(type('Сводка на утро', draft, false).revision).toBe(5);
  } finally { now.mockRestore(); }
});

it('takes over an automatic save the application was stopped after', async () => {
  const first = catalog.save({ graph, expected: null, autosave: true });
  const save = vi.spyOn(db.graphs, 'remember').mockImplementationOnce((item, actor, persist) => {
    // The file is in place and the history is not: what a crash between the two leaves.
    const raw = new Database(join(home, 'state/runtime.db'));
    raw.prepare('INSERT INTO workflow_writes VALUES(?,?,?,?,?)').run('replay', id, item.revision, item.digest, JSON.stringify(actor));
    raw.close();
    persist!();
    throw new Error('Stopped');
  });
  expect(() => catalog.save({ graph: { ...graph, name: 'Последняя правка' }, expected: { revision: 1, digest: first.digest }, autosave: true })).toThrow('Stopped');
  save.mockRestore();
  db.close();
  await open();
  expect(catalog.get(id).draft).toMatchObject({ revision: 1, graph: { name: 'Последняя правка' } });
  expect(catalog.get(id).changes).toHaveLength(1);
});

it('creates drafts from templates and copies under a free id and name (S8-11)', () => {
  const blank = catalog.create({ kind: 'template', template: 'blank' }), second = catalog.create({ kind: 'template', template: 'blank' });
  expect([blank, second].map(item => [item.graph.id, item.graph.name])).toEqual([['process', 'Новый процесс'], ['process-2', 'Новый процесс 2']]);
  const first = catalog.save({ graph, expected: null });
  catalog.save({ graph: { ...graph, name: 'Другая сводка' }, expected: { revision: first.revision, digest: first.digest } });
  expect(catalog.create({ kind: 'copy', id }).graph).toEqual({ ...graph, id: id + '-copy', name: 'Другая сводка · копия' });
  expect(catalog.create({ kind: 'copy', id, revision: 1 }).graph).toMatchObject({ id: id + '-copy-2', name: 'Утренняя сводка · копия' });
  expect(catalog.get(id + '-copy').changes[0]?.actor).toEqual({ by: 'user', tool: 'copy', source: { id, revision: 2 } });
  catalog.save({ graph: dailyMailGraph('okno'), expected: null });
  expect(catalog.create({ kind: 'copy', id: 'daily-mail' }).graph).toMatchObject({ id: 'daily-mail-copy', nodes: [{ type: 'letters', parameters: { source: 'okno' } }, { type: 'agent' }, { type: 'draft' }] });
  expect(() => catalog.create({ kind: 'copy', id: 'missing' })).toThrow();
});

it('knows who first wrote a step through a copy and a restored version (S8-10)', () => {
  const agent = { by: 'thread' as const, tool: 'workflow_update', origin: randomUUID() };
  const has = (prompt: string) => (item: typeof graph) => item.nodes.some(node => node.type === 'agent' && node.parameters.prompt === prompt);
  const named = (prompt: string) => ({ ...graph, nodes: graph.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, prompt } } : node) });
  const ref = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const by = (key: string, revision: number, name: string) => db.graphs.writer(key, revision, has(name))?.by;
  const first = catalog.save({ graph: named('Агент'), expected: null }, agent);
  const second = catalog.save({ graph: named('Человек'), expected: ref(first) });
  expect([by(id, 1, 'Агент'), by(id, 2, 'Человек'), by(id, 2, 'Агент')]).toEqual(['thread', 'user', undefined]);
  // The person brings the agent's step back, and copies it, also twice.
  const third = catalog.restore({ id, revision: 1, expected: ref(second) });
  expect(by(id, third.revision, 'Агент')).toBe('thread');
  const copy = catalog.create({ kind: 'copy', id }), again = catalog.create({ kind: 'copy', id: copy.graph.id }), own = catalog.create({ kind: 'copy', id, revision: 2 });
  expect([by(copy.graph.id, 1, 'Агент'), by(again.graph.id, 1, 'Агент'), by(own.graph.id, 1, 'Человек')]).toEqual(['thread', 'thread', 'user']);
  // Whose it was is not known any more: then it is nobody's word.
  expect(catalog.remove({ id: copy.graph.id, expected: ref(copy) })).toEqual({ ok: true });
  expect(by(again.graph.id, 1, 'Агент')).toBeUndefined();
});

it('deletes a draft with its history, also a damaged one and one without a file, and never a process that ran or was published (S8-11)', () => {
  const draft = () => { const { revision, digest } = catalog.save({ graph, expected: null }); return { revision, digest }; };
  const known = (text: string) => { const store = new Database(join(home, 'state/runtime.db'), { readonly: true }); try { return store.prepare(text).pluck().get(); } finally { store.close(); } };
  let expected = draft();
  expect(catalog.remove({ id, expected: { ...expected, revision: 2 } })).toEqual({ ok: false, reason: 'changed' });
  expect(catalog.remove({ id, expected })).toEqual({ ok: true });
  expect(catalog.list().map(item => item.id)).not.toContain(id);
  expect(known('SELECT count(*) FROM workflow_changes')).toBe(0);
  expect(known("SELECT target FROM audit_log WHERE action='workflow.removed'")).toBe(id);
  // Damaged: only against the exact bytes the person saw.
  expected = draft();
  writeFileSync(file, '{');
  expect(catalog.remove({ id, expected })).toEqual({ ok: false, reason: 'changed' });
  expect(catalog.remove({ id, expected: null, damagedDraft: catalog.get(id).damagedDraft })).toEqual({ ok: true });
  // The file went by itself.
  draft();
  unlinkSync(file);
  expect(catalog.remove({ id, expected: null })).toEqual({ ok: true });
  expected = draft();
  const { run } = db.runs.enqueue(id, { source: 'manual', key: 'k', title: 'Пример', project: graph.project, time: new Date().toISOString() }, 0, expected);
  expect(catalog.remove({ id, expected })).toEqual({ ok: false, reason: 'runs' });
  db.runs.finish(run.id, 'cancelled');
  db.graphs.apply(id, expected, 'archived');
  expect(catalog.remove({ id, expected })).toEqual({ ok: false, reason: 'published' });
  expect(catalog.get(id).draft).toMatchObject(expected);
});
