import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { graphOperation, summaryGraph, type GraphAgentTask, type NodeRequest } from '@flow/shared';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { summaryFixture } from './summary';
import { testPlan, workflowTests } from './workflow-tests';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const version = { revision: 1, digest: 'a'.repeat(64) };
const input = { id: graph.id, version, testId: randomUUID() };
const agent = vi.fn(async ({ model }: GraphAgentTask) => ({ model, threadId: randomUUID(), report: '3 ошибки' }));
const request = (i: number): NodeRequest => ({ runId: input.testId, executionId: '2', nodeId: graph.nodes[i]!.id,
  kind: graphOperation(graph.nodes[i]!) });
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
  const tests = workflowTests({ home, catalog, history: db.graphs, runtime, agent, transcript: '1'.repeat(64), timeout: 0 });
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
