import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { summaryGraph, type GraphRevision, type WorkflowTestReport } from '@flow/shared';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { publicationService, revisionOf, type PublicationService } from './publication';
import { summaryFixture } from './summary';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const fixtures = summaryFixture('b'.repeat(64));
const { id } = graph;
let home: string;
let db: Storage;
let catalog: WorkflowCatalog;
let service: PublicationService;
let version: GraphRevision;
let report: WorkflowTestReport;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-publication-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(home, folder));
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
  service = publicationService(catalog, {
    validate: fixtures.validate, checked: input => db.graphs.tested(input.id, input.version),
  }, db, vi.fn());
  version = revisionOf(catalog.save({ graph, expected: null }));
  report = { id, version, testId: randomUUID(), ok: true, finishedAt: new Date().toISOString(), executionId: '1',
    fixture: fixtures.fixture, steps: graph.nodes.map(node => node.id), sent: 0, events: 3, channel: 'billing', summary: '3 ошибки' };
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
function request() {
  return service.request({ id, version, action: 'publish' });
}
function pending() {
  db.graphs.recordTest(report);
  const card = db.publications.get(request().id);
  return { decision: 'approve' as const, digest: card.digest, id: card.id, version: card.version };
}
function change(sql: string, runtime = false) {
  const file = new Database(join(home, runtime ? 'state/runtime.db' : 'flow.db'), { fileMustExist: true });
  try { file.exec(sql); } finally { file.close(); }
}

it('requires a matching complete test and immutable, single-use human receipt without creating a run or granting rights', () => {
  expect(request).toThrow('Fresh test');
  db.graphs.recordTest({ ...report, steps: ['analyst'] });
  expect(request).toThrow('Fresh test');
  const command = pending();
  const rights = db.publications.rights(id);
  expect(request().id).toBe(command.id);
  expect(() => service.decide({ ...command, digest: 'f'.repeat(64) })).toThrow();
  expect(() => db.publications.approved(command.id)).toThrow();
  expect(service.decide(command).status).toBe('approved');
  expect(db.publications.approved(command.id).content.version).toEqual(version);
  expect(() => service.decide(command)).toThrow();
  expect(() => change('UPDATE approvals SET actor=\'other\'', true)).toThrow();
  expect(db.publications.rights(id)).toBe(rights);
  expect(db.runs.list()).toEqual([]);
  expect(db.graphs.applied(id)).toBeNull();
  expect(catalog.files.read(id, false)).toBeUndefined();
});

it.each(['version', 'trigger', 'report', 'rights', 'schedule', 'file', 'permission reset'] as const)(
  'expires the pending decision when %s changes', reason => {
    if (reason === 'permission reset') change("INSERT INTO permissions VALUES('role','tool','allow')");
    const command = pending();
    if (reason === 'version') catalog.save({ graph: { ...graph, name: 'Иная сводка' }, expected: version });
    if (reason === 'trigger') catalog.save({ graph: { ...graph, trigger: { kind: 'chat' } }, expected: version });
    if (reason === 'report') db.graphs.recordTest({ ...report, testId: randomUUID() });
    if (reason === 'rights') change("INSERT INTO permissions VALUES('role','tool','deny')");
    if (reason === 'schedule') change("INSERT INTO schedules VALUES ('one','sample','0 7 * * *','UTC',1)");
    if (reason === 'file') catalog.files.write(graph, false, null);
    if (reason === 'permission reset') change("UPDATE permissions SET policy='deny'; UPDATE permissions SET policy='allow'");
    expect(service.decide(command).status).toBe('expired');
    expect(() => db.publications.approved(command.id)).toThrow();
    expect(service.list().find(item => item.id === command.id)?.status).toBe('expired');
    expect(db.graphs.applied(id)).toBeNull();
  });

it('separates rejection, deactivation and archival from editing an unpublished revision', () => {
  const decision = pending();
  expect(service.decide({ ...decision, decision: 'reject' }).status).toBe('rejected');
  expect(catalog.get(id).draft?.graph).toEqual(graph);
  expect(() => service.request({ id, version, action: 'archive' })).toThrow();
  catalog.files.write(graph, false, null);
  db.graphs.apply(id, version, 'active');
  const request = service.request({ id, version, action: 'unpublish' });
  const other = service.request({ id, version, action: 'archive' });
  expect(db.publications.get(request.id).status).toBe('expired');
  expect(db.publications.get(other.id).content.previous?.status).toBe('active');
  expect(db.graphs.applied(id)?.status).toBe('active');
});
