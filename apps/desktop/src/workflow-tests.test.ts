import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { connectSteps, graphOperation, summaryGraph, usesRemovedSteps, workflowDocument, type GraphAgentTask, type NodeRequest, type WorkflowDocument } from '@flow/shared';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { publicationService } from './publication';
import { summaryFixture, testedProfiles } from './summary';
import { testPlan, workflowTests } from './workflow-tests';
import { oldConversation } from './test-conversation';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const version = { revision: 1, digest: 'a'.repeat(64) };
const input = { id: graph.id, version, testId: randomUUID() };
const agent = vi.fn(async ({ model }: GraphAgentTask) => ({ model, threadId: randomUUID(), report: '3 ошибки' }));
const request = (i: number): NodeRequest => ({ runId: input.testId, executionId: '2', nodeId: graph.nodes[i]!.id,
  kind: graphOperation(graph.nodes[i]!) as NodeRequest['kind'] });
function plan(workflowId = 'demo') {
  const value = testPlan(input, { ...version, graph }, agent, new AbortController().signal);
  value.bind({ request: async () => ({ id: '2', status: 'running', workflowId }) }, 'demo');
  return value;
}

it('binds every step to one active execution, graph, version and node', async () => {
  const value = plan();
  for (const index of [0, 1, 2]) await value.perform(request(index));
  expect(value.finish('2')).toMatchObject({ events: 3, sent: 0, summary: '3 ошибки', channel: 'billing' });
  expect(() => value.finish('3')).toThrow('unexpectedStep');
  await expect(plan('foreign').perform(request(0))).rejects.toThrow('unexpectedStep');
  const stale = testPlan(input, { ...version, revision: 3, graph }, agent, new AbortController().signal);
  stale.bind({ request: async () => { throw new Error(); } }, 'demo');
  await expect(stale.perform(request(0))).rejects.toThrow('unexpectedStep');
});

it('tells which block the check is at and what the block left', async () => {
  const progress = vi.fn();
  const watched = () => {
    const value = testPlan(input, { ...version, graph }, agent, new AbortController().signal, undefined, undefined, progress);
    value.bind({ request: async () => ({ id: '2', status: 'running', workflowId: 'demo' }) }, 'demo');
    return value;
  };
  const value = watched();
  for (const index of [0, 1, 2]) await value.perform(request(index));
  const of = (index: number, status: string) => ({ testId: input.testId, workflowId: graph.id, nodeId: graph.nodes[index]!.id, status });
  expect(progress.mock.calls.map(([step]) => step)).toEqual([0, 1, 2].flatMap(index => [of(index, 'running'), expect.objectContaining(of(index, 'completed'))]));
  expect(progress).toHaveBeenCalledWith({ ...of(1, 'completed'), summary: '3 ошибки' });
  progress.mockClear();
  agent.mockRejectedValueOnce(new Error('Codex'));
  const failing = watched();
  await failing.perform(request(0));
  await expect(failing.perform(request(1))).rejects.toThrow();
  expect(progress).toHaveBeenLastCalledWith(of(1, 'failed'));
});

it('passes a team approval in the test on recorded data without a lab step for it', async () => {
  const { draftGraph } = await import('@flow/engine');
  const nodes = [...graph.nodes.slice(0, 2), { id: 'approval-1', name: 'Одобрение 1', type: 'approval' as const, position: [500, 0] as [number, number],
    parameters: {} }, graph.nodes[2]!];
  const team = workflowDocument.parse({ ...graph, deployment: 'team', nodes, connections: connectSteps(nodes) });
  expect(summaryFixture('b'.repeat(64)).validate(team)).toMatchObject({ ok: true });
  expect(draftGraph(team).nodes.map(node => node.type)).not.toContain('CUSTOM.flowApproval');
  const value = testPlan(input, { ...version, graph: team }, agent, new AbortController().signal);
  value.bind({ request: async () => ({ id: '2', status: 'running', workflowId: 'demo' }) }, 'demo');
  await value.perform(request(0));
  await value.perform(request(1));
  await value.perform(request(2));
  expect(value.finish('2')).toMatchObject({ steps: ['source', 'analyst', 'approval-1', 'message'], summary: '3 ошибки' });
});

it.each([request(1), { ...request(0), kind: 'compose' as const }, { ...request(0), runId: randomUUID() },
  { ...request(0), nodeId: 'custom' }])('rejects a substituted step before any agent access', async data => {
  agent.mockClear();
  const value = plan();
  await expect(value.perform(data)).rejects.toThrow('unexpectedStep');
  await expect(value.perform(request(0))).rejects.toThrow('unexpectedStep');
  expect(agent).not.toHaveBeenCalled();
});

it('prevents duplicate and concurrent calls and changed execution IDs', async () => {
  const value = plan();
  await value.perform(request(0));
  await expect(value.perform({ ...request(1), executionId: '5' })).rejects.toThrow('unexpectedStep');
  const parallel = plan();
  const first = parallel.perform(request(0));
  await expect(parallel.perform(request(0))).rejects.toThrow('unexpectedStep');
  await first;
  expect(() => parallel.finish('2')).toThrow('unexpectedStep');
});

it('rejects unknown node types and missing substitutions and fingerprints the source recording', () => {
  const fixture = summaryFixture('c'.repeat(64));
  expect(fixture.validate(graph)).toMatchObject({ ok: true });
  expect(fixture.validate({ ...graph, project: 'other' })).toEqual({ ok: false, reason: 'missingFixture' });
  expect(fixture.validate({ ...graph, nodes: [{ ...graph.nodes[0], type: 'code' } as never] }))
    .toEqual({ ok: false, reason: 'forbidden' });
  expect(fixture.validate({ ...graph, trigger: { kind: 'event', source: 'sentry', event: 'unknown' } }))
    .toEqual({ ok: false, reason: 'missingFixture' });
  expect(fixture.fixture).not.toBe(summaryFixture('b'.repeat(64)).fixture);
});

let home: string;
let db: Storage;
let catalog: WorkflowCatalog;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-draft-'));
  for (const folder of ['state/n8n', 'backups', 'workflows']) mkdirSync(join(home, folder), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('times out without accepting late results, releasing the check for a retry', async () => {
  const { revision, digest } = catalog.save({ graph, expected: null });
  const runtime = () => ({ node: 'missing', cli: 'missing', launcher: '', extensions: home, version: '0', nodeMajor: '0' });
  const tests = workflowTests({ live: false, home, catalog, history: db.graphs, runtime, agent, transcript: '1'.repeat(64), timeout: 0 });
  const target = { ...input, version: { revision, digest } };
  const first = tests.test(target);
  expect(await tests.test(target)).toEqual({ ok: false, reason: 'busy' });
  expect(await first).toEqual({ ok: false, reason: 'timeout' });
  const second = tests.test(target);
  const closing = tests.close();
  expect(await second).toEqual({ ok: false, reason: 'cancelled' });
  await closing;
  expect(tests.checked(target)).toBeNull();
  expect(catalog.get(graph.id).published).toBeNull();
});

it('invalidates a pending publication only when an effective profile used in the rehearsal changes', () => {
  const { revision, digest } = catalog.save({ graph, expected: null });
  const transcript = 'a'.repeat(64);
  const presets = () => db.getSettings('codex').presets;
  const tests = workflowTests({ live: false, home, catalog, history: db.graphs, runtime: () => undefined, agent, transcript, presets });
  const service = publicationService(catalog, tests, db, vi.fn());
  const target = { id: graph.id, version: { revision, digest } };
  db.graphs.recordTest({ ...target, testId: randomUUID(), executionId: '1', ok: true, sent: 0, events: 3,
    finishedAt: new Date().toISOString(), fixture: summaryFixture(transcript).fixture, steps: graph.nodes.map(node => node.id),
    summary: 'Отчёт', channel: 'billing', profiles: testedProfiles(graph, presets()) });
  const { id } = service.request({ ...target, action: 'publish' });
  const card = db.publications.get(id);
  const settings = presets()!;
  settings.reviewer.model = 'fast';
  db.setSettings('codex', { presets: settings });
  expect(tests.checked(target)).not.toBeNull();
  settings.analyst.instruction = 'brief';
  db.setSettings('codex', { presets: settings });
  expect(tests.checked(target)).toBeNull();
  expect(service.decide({ id, version: card.version, digest: card.digest, decision: 'approve' }).status).toBe('expired');
  expect(() => service.request({ ...target, action: 'publish' })).toThrow('Fresh test');
});

it('does not check text nobody can see, and tells why', async () => {
  const { digest } = catalog.save({ graph, expected: null });
  const hidden = { ...graph, name: 'Сводка\u200b' };
  catalog.files.write(hidden, true, digest);
  const { draft } = catalog.get(graph.id);
  const runtime = () => ({ node: 'missing', cli: 'missing', launcher: '', extensions: home, version: '0', nodeMajor: '0' });
  const tests = workflowTests({ live: false, home, catalog, history: db.graphs, runtime, agent, transcript: '1'.repeat(64) });
  expect(await tests.test({ ...input, version: { revision: draft!.revision, digest: draft!.digest } })).toEqual({ ok: false, reason: 'text' });
  await tests.close();
});

it('never lets an automatic save go over a version whose check was cancelled', async () => {
  const at = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const first = at(catalog.save({ graph, expected: null, autosave: true }));
  const runtime = () => ({ node: 'missing', cli: 'missing', launcher: '', extensions: home, version: '0', nodeMajor: '0' });
  const tests = workflowTests({ live: false, home, catalog, history: db.graphs, runtime, agent, transcript: '1'.repeat(64) });
  const result = tests.test({ ...input, version: first });
  tests.cancel(input.testId);
  expect(await result).toEqual({ ok: false, reason: 'cancelled' });
  expect(catalog.save({ graph: { ...graph, name: 'После проверки' }, expected: first, autosave: true }).revision).toBe(2);
  expect(catalog.version(graph.id, 1)).toMatchObject(first);
  await tests.close();
});

it('names the removed channels as the reason a process cannot be tested, in the training build and in the released app', () => {
  const options = { home: '', history: {} as never, runtime: () => undefined, agent, transcript: '' };
  for (const live of [false, true])
    expect(workflowTests({ ...options, live, catalog: { removed: (graph: WorkflowDocument) => usesRemovedSteps(graph, live) } as never }).validate(oldConversation())).toEqual({ ok: false, reason: 'removed' });
});
