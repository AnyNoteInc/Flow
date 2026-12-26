import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRedactor } from '@flow/logging';
import { openStorage, type Storage } from '@flow/db';
import { patchGraph, summaryGraph, type CommandCard, type GraphRevision } from '@flow/shared';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { commandReview } from './command-review';
import { revisionOf } from './publication';
import { oldConversation } from './test-conversation';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const { id } = graph;
const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
let home: string;
let db: Storage;
let catalog: WorkflowCatalog;
let revision: GraphRevision;
const changed = vi.fn<(item: CommandCard) => void>();
async function open() {
  db = await openStorage(home, { migrationsFolder, mode: 'replay' });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-commands-'));
  for (const name of ['state', 'backups', 'workflows']) mkdirSync(join(home, name));
  await open();
  revision = revisionOf(catalog.save({ graph, expected: null }));
  catalog.files.write(graph, false, null);
  db.graphs.apply(id, revision, 'active');
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
function propose() {
  const service = commandReview(db, catalog, changed, vi.fn());
  const value = service.draft('workflow_update', { ...graph, name: 'Новая сводка' }, revision, {
    decision: 'ask', signal: new AbortController().signal, check: vi.fn(),
    subject: { role: 'assistant', threadId: randomUUID(), workflowId: id, session: randomUUID() },
  });
  const { id: cardId, version, digest } = db.commands.get(value.cardId);
  return { service, command: { id: cardId, version, digest, decision: 'approve' as const } };
}

it('resumes a failed write after restart without a second human decision', async () => {
  const { service, command } = propose();
  vi.spyOn(catalog, 'save').mockImplementationOnce(() => { throw new Error('Failed write'); });
  expect(service.decide(command).status).toBe('applying');
  db.close();
  await open();
  const restored = commandReview(db, catalog, changed, vi.fn());
  restored.recover();
  expect(db.commands.get(command.id).status).toBe('approved');
  expect(catalog.get(id).draft?.graph.name).toBe('Новая сводка');
  expect(catalog.get(id).published?.graph).toEqual(graph);
  expect(() => restored.retry(command.id)).toThrow();
  expect(() => restored.decide(command)).toThrow();
});

it.each(['deactivated', 'replaced', 'edited'] as const)('expires a pending edit on a %s source', action => {
  const { service, command } = propose();
  if (action === 'deactivated') db.graphs.apply(id, revision, 'inactive');
  if (action === 'replaced') catalog.files.write({ ...graph, name: 'Иная' }, false, revision.digest);
  if (action === 'edited') {
    vi.spyOn(catalog, 'save').mockImplementationOnce(() => { throw new Error('Disk'); });
    expect(service.decide(command).status).toBe('applying');
    catalog.save({ graph: { ...graph, name: 'Обновлено' }, expected: revision });
    expect(service.retry(command.id).status).toBe('expired');
  } else expect(service.decide(command).status).toBe('expired');
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'expired' }));
  expect(catalog.get(id).draft?.graph.name).not.toBe('Новая сводка');
});

it('applies a patch to an isolated copy, preserving the source on an invalid final operation', () => {
  const previous = structuredClone(graph);
  expect(() => patchGraph(graph, { id, expected: revision, changes: [
    { op: 'rename', name: 'Другая' }, { op: 'move', node: 'message', after: 'source' },
  ] })).toThrow();
  expect(graph).toEqual(previous);
});


it.each(['approve', 'reject'] as const)('expires %s if the draft was replaced by a symlink', decision => {
  const { service, command } = propose();
  const path = join(home, 'workflows', id + '.draft.json');
  const target = join(home, 'unchanged');
  writeFileSync(target, 'untouched');
  unlinkSync(path);
  symlinkSync(target, path);
  expect(service.decide({ ...command, decision }).status).toBe('expired');
  expect(readFileSync(target, 'utf8')).toBe('untouched');
});


it.each(['approve', 'reject', 'unchanged'] as const)('returns only a draft saved by the originating chat on %s', scenario => {
  const decision = scenario === 'reject' ? 'reject' : 'approve';
  const received = vi.fn();
  const service = commandReview(db, catalog, changed, vi.fn(), received);
  const threadId = randomUUID();
  const { cardId } = service.draft('workflow_update', scenario === 'unchanged' ? graph : { ...graph, name: 'Краткая сводка' }, revision, {
    decision: 'ask', signal: new AbortController().signal, check: vi.fn(),
    subject: { role: 'chat', threadId, session: randomUUID() },
  });
  const { version, digest } = db.commands.get(cardId);
  service.decide({ id: cardId, version, digest, decision });
  if (scenario === 'approve') {
    expect(received).toHaveBeenCalledExactlyOnceWith(threadId, { id, version: revisionOf(catalog.get(id).draft!) });
  } else {
    expect(received).not.toHaveBeenCalled();
  }
});

// S8-03: the card was approved in an older «Поток»; its write was interrupted, and now its steps no longer exist.
it('expires a request for a process with the removed channels, pending or already approved', async () => {
  const old = oldConversation(id);
  for (const approved of [false, true]) {
    const card = db.commands.create({ workflowId: id, tool: 'workflow_update', requester: randomUUID(), role: 'assistant',
      action: { kind: 'draft', graph: old, expected: revision }, current: { ...revision, status: 'active' }, changes: ['Связь'], rights: db.publications.rights(id) });
    const decision = { id: card.id, version: card.version, digest: card.digest, decision: 'approve' as const };
    if (approved) db.commands.decide(decision, true);
    const service = commandReview(db, catalog, changed, vi.fn());
    if (approved) service.recover(); else service.decide(decision);
    expect(db.commands.get(card.id).status).toBe('expired');
  }
  expect(catalog.get(id).draft?.graph).toEqual(graph);
});
