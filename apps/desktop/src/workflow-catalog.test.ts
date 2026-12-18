import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { summaryGraph } from '@flow/shared';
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
  expect(() => catalog.save({ graph, expected })).toThrow('Stale');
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
  expect(() => catalog.save({ graph, expected: { revision, digest } })).toThrow('Stale');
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
