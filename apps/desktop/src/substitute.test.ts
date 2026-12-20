import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import {
  companySummaryGraph, connectSteps, graphOperation, workflowDocument, type GraphAgentTask, type GraphNode, type NodeRequest, type ServiceConnection,
} from '@flow/shared';
import { publicationService } from './publication';
import { summaryFixture, testedProfiles } from './summary';
import { substituteData, substituteFixture, substituteValidation } from './substitute';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { testPlan, workflowTests } from './workflow-tests';

const sentry: ServiceConnection = { kind: 'sentry', name: 'company-sentry', origin: 'https://sentry.corp.example',
  organization: 'acme', projects: ['checkout'], token: '${secret:company.company-sentry.token}' };
const gitlab: ServiceConnection = { kind: 'gitlab', name: 'company-gitlab', origin: 'https://gitlab.corp.example',
  projects: ['shop/checkout'], token: '${secret:company.company-gitlab.token}' };
const saved = new Map<string, ServiceConnection>([[sentry.name, sentry], [gitlab.name, gitlab]]);
const company = { connection: (name: string) => saved.get(name) };
const graph = companySummaryGraph('checkout-summary', sentry.name, 'checkout');
const version = { revision: 1, digest: 'a'.repeat(64) };
const input = { id: graph.id, version, testId: randomUUID() };
const agent = vi.fn(async ({ model }: GraphAgentTask) => ({ model, threadId: randomUUID(), report: 'Три тестовые ошибки' }));
const withNodes = (nodes: GraphNode[]) => workflowDocument.parse({ ...graph, nodes, connections: connectSteps(nodes) });
const wait = (source: 'gitlab' | 'jira' | 'sentry', target: string): GraphNode =>
  ({ id: 'wait', name: 'Ожидание', type: 'wait', position: [400, 0], parameters: { source, target, timeoutMinutes: 60 } });

it('checks a process against saved company connections, not the recorded fixture', () => {
  const { validate, fixture } = substituteValidation(company.connection);
  expect(validate(graph)).toEqual({ ok: true, fixture: substituteFixture });
  expect(fixture).not.toBe(summaryFixture('b'.repeat(64)).fixture);
  expect(substituteValidation(() => undefined).validate(graph)).toEqual({ ok: false, reason: 'missingFixture' });
  expect(substituteValidation(() => gitlab).validate(graph)).toEqual({ ok: false, reason: 'missingFixture' });
  const [source, analyst, message] = graph.nodes as [GraphNode, GraphNode, GraphNode];
  expect(validate(withNodes([source, analyst, wait('gitlab', 'mr-42'), message]))).toMatchObject({ ok: true });
  expect(validate(withNodes([source, analyst, wait('jira', 'SHOP-7'), message]))).toMatchObject({ ok: true });
  expect(validate(withNodes([source, analyst, wait('sentry', 'CHECKOUT-1'), message]))).toEqual({ ok: false, reason: 'forbidden' });
  expect(validate({ ...graph, nodes: [{ ...source, type: 'code' } as never] })).toEqual({ ok: false, reason: 'forbidden' });
});

it('builds the run and the collected events from the process, all marked as test data', () => {
  const now = Date.parse('2026-12-20T10:00:00Z');
  const data = substituteData({ ...graph, trigger: { kind: 'event', source: 'sentry', event: 'issue.created' } }, () => now);
  expect(data.run.event).toMatchObject({ source: 'sentry', eventType: 'issue.created', project: 'checkout' });
  const events = data.recent('sentry', 'checkout', now - 60_000 * 60);
  expect(events).toHaveLength(3);
  expect(events.every(event => event.title.startsWith('Тестовое событие') && event.project === 'checkout')).toBe(true);
  expect(data.recent('sentry', 'other', 0)).toEqual([]);
  expect(data.recent('gitlab', 'checkout', now - 60_000 * 15)).toHaveLength(1);
});

it('runs every step on substitute data through the live executor', async () => {
  agent.mockClear();
  const value = testPlan(input, { ...version, graph }, agent, new AbortController().signal, undefined, undefined, company);
  value.bind({ request: async () => ({ id: '2', status: 'running', workflowId: 'demo' }) }, 'demo');
  const request = (i: number): NodeRequest => ({ runId: input.testId, executionId: '2', nodeId: graph.nodes[i]!.id, kind: graphOperation(graph.nodes[i]!) });
  for (const index of [0, 1, 2]) await value.perform(request(index));
  expect(value.finish('2')).toMatchObject({ events: 3, sent: 0, summary: 'Три тестовые ошибки', channel: 'checkout' });
  const task = agent.mock.calls[0]![0];
  expect(task.input).toContain('Тестовое событие 1 · sentry · checkout');
  expect(task.input).not.toMatch(/PAY-241|billing/);
});

let home: string;
let db: Storage;
let catalog: WorkflowCatalog;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-substitute-'));
  for (const folder of ['state/n8n', 'backups', 'workflows']) mkdirSync(join(home, folder), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  catalog = workflowCatalog(home, db.graphs, createRedactor());
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('publishes after a test on substitute data and not after one on the recorded fixture', () => {
  const { revision, digest } = catalog.save({ graph, expected: null });
  const tests = workflowTests({ home, catalog, history: db.graphs, runtime: () => undefined, agent, transcript: '', company });
  const service = publicationService(catalog, tests, db, vi.fn());
  const target = { id: graph.id, version: { revision, digest } };
  const report = { ...target, testId: randomUUID(), executionId: '1', ok: true as const, sent: 0 as const, events: 3,
    finishedAt: new Date().toISOString(), steps: graph.nodes.map(node => node.id), summary: 'Отчёт', channel: 'checkout',
    profiles: testedProfiles(graph) };
  db.graphs.recordTest({ ...report, fixture: summaryFixture('a'.repeat(64)).fixture });
  expect(tests.checked(target)).toBeNull();
  expect(() => service.request({ ...target, action: 'publish' })).toThrow('Fresh test');
  db.graphs.recordTest({ ...report, fixture: substituteFixture });
  expect(tests.checked(target)).toMatchObject({ fixture: substituteFixture });
  const card = db.publications.get(service.request({ ...target, action: 'publish' }).id);
  expect(card.content.connections).toEqual([sentry.name]);
  saved.delete(sentry.name);
  try { expect(() => service.request({ ...target, action: 'publish' })).toThrow('Fresh test'); }
  finally { saved.set(sentry.name, sentry); }
});
