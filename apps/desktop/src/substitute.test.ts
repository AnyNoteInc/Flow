import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import {
  connectSteps, dailyMailGraph, graphOperation, workflowDocument, type GraphAgentTask, type GraphNode, type NodeRequest,
} from '@flow/shared';
import { mailboxOwner, publicationService } from './publication';
import { summaryFixture, testedProfiles } from './summary';
import { dailyMailFixture, substituteData, substituteFixture, substituteValidation } from './substitute';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { testPlan, workflowTests } from './workflow-tests';

const nodes: GraphNode[] = [
  { id: 'agent', name: 'Аналитик', type: 'agent', position: [0, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Составь план дня.' } },
  { id: 'result', name: 'Результат', type: 'draft', position: [250, 0], parameters: { channel: 'checkout' } },
];
const graph = workflowDocument.parse({ schemaVersion: 1, id: 'checkout-summary', name: 'План дня', project: 'checkout', trigger: { kind: 'manual' },
  nodes, connections: connectSteps(nodes) });
const version = { revision: 1, digest: 'a'.repeat(64) };
const input = { id: graph.id, version, testId: randomUUID() };
const agent = vi.fn(async ({ model }: GraphAgentTask) => ({ model, threadId: randomUUID(), report: 'Три тестовые ошибки' }));

it('checks a process on data made up from the process itself, not on the recorded fixture', () => {
  expect(substituteValidation(graph)).toEqual({ ok: true, fixture: substituteFixture });
  expect(substituteFixture).not.toBe(summaryFixture('b'.repeat(64)).fixture);
  expect(substituteValidation({ ...graph, nodes: [{ ...nodes[0], type: 'code' } as never] })).toEqual({ ok: false, reason: 'forbidden' });
  expect(substituteData(graph).run.event).toMatchObject({ source: 'manual', project: 'checkout', title: 'Тестовый запуск · План дня' });
  expect(substituteData({ ...graph, trigger: { kind: 'schedule', cron: '0 9 * * *', timeZone: 'Europe/Moscow', catchUp: false } }).run.event.source).toBe('schedule');
});

it('runs every step on substitute data through the live executor', async () => {
  agent.mockClear();
  const value = testPlan(input, { ...version, graph }, agent, new AbortController().signal, undefined, true);
  value.bind({ request: async () => ({ id: '2', status: 'running', workflowId: 'demo' }) }, 'demo');
  const request = (i: number): NodeRequest => ({ runId: input.testId, executionId: '2', nodeId: graph.nodes[i]!.id, kind: graphOperation(graph.nodes[i]!) as NodeRequest['kind'] });
  for (const index of [0, 1]) await value.perform(request(index));
  expect(value.finish('2')).toMatchObject({ sent: 0, summary: 'Три тестовые ошибки', channel: 'checkout' });
  const task = agent.mock.calls[0]![0];
  expect(task.input).toContain('Тестовый запуск · План дня');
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

it('rehearses the Apple Mail graph without any live agent or connector, then binds the publication to one account', async () => {
  const mail = dailyMailGraph();
  const { revision, digest } = catalog.save({ graph: mail, expected: null });
  const target = { id: mail.id, version: { revision, digest }, testId: randomUUID() };
  const external = vi.fn(async () => { throw new Error('No external access'); });
  const tests = workflowTests({ live: true, home, catalog, history: db.graphs, runtime: () => undefined, agent: external, transcript: '' });
  expect(tests.validate(mail)).toEqual({ ok: true, fixture: dailyMailFixture });
  expect(tests.validate({ ...mail, memory: true })).toEqual({ ok: false, reason: 'forbidden' });
  const plan = testPlan(target, { ...target.version, graph: mail }, external, new AbortController().signal, undefined, true);
  plan.bind({ request: async () => ({ id: '2', status: 'running', workflowId: 'lab' }) }, 'lab');
  expect(() => plan.finish('2')).toThrow('unexpectedStep');
  await plan.perform({ runId: target.testId, executionId: '2', nodeId: mail.nodes[0]!.id, kind: 'agent' });
  const result = plan.finish('2');
  expect(result).toMatchObject({ events: 1, sent: 0, summary: expect.stringContaining('Учебная сводка') });
  expect(external).not.toHaveBeenCalled();
  const report = { ...target, ...result, ok: true as const, profiles: testedProfiles(mail), finishedAt: new Date().toISOString() };
  db.graphs.recordTest({ ...report, fixture: substituteFixture });
  expect(tests.checked(target)).toBeNull();
  db.graphs.recordTest({ ...report, fixture: dailyMailFixture });
  let owner: string | undefined;
  const service = publicationService(catalog, tests, db, vi.fn(), () => owner);
  const request = () => db.publications.get(service.request({ id: mail.id, version: target.version, action: 'publish' }).id);
  expect(request).toThrow('Apple Mail access unavailable');
  owner = 'a'.repeat(64);
  const first = request();
  expect(first.content.commGrant).toEqual(mailboxOwner('daily-mail', owner));
  expect(JSON.stringify(first)).not.toContain(owner);
  expect(first.content.changes.join(' ')).toMatch(/ручном запуске.*Computer Use.*Apple Mail.*Exchange.*Модель.*фрагмент.*до 50 видимых.*отдельное подтверждение/);
  owner = undefined;
  expect(service.list()).toEqual([]);
  expect(db.publications.get(first.id).status).toBe('pending');
  owner = 'a'.repeat(64);
  expect(service.list()).toEqual([first]);
  owner = 'b'.repeat(64);
  const approve = ({ id, version, digest }: typeof first) => service.decide({ id, version, digest, decision: 'approve' });
  expect(approve(first).status).toBe('expired');
  const second = request();
  expect(second.content.commGrant).not.toEqual(first.content.commGrant);
  expect(approve(second).status).toBe('approved');
  expect(db.publications.approved(second.id).content.commGrant).toEqual(mailboxOwner('daily-mail', owner));
  expect(db.runs.list()).toEqual([]);
});

it('publishes after a test on substitute data and not after one on the recorded fixture', () => {
  const { revision, digest } = catalog.save({ graph, expected: null });
  const tests = workflowTests({ live: true, home, catalog, history: db.graphs, runtime: () => undefined, agent, transcript: '' });
  const service = publicationService(catalog, tests, db, vi.fn());
  const target = { id: graph.id, version: { revision, digest } };
  const report = { ...target, testId: randomUUID(), executionId: '1', ok: true as const, sent: 0 as const, events: 0,
    finishedAt: new Date().toISOString(), steps: graph.nodes.map(node => node.id), summary: 'Отчёт', channel: 'checkout',
    profiles: testedProfiles(graph) };
  db.graphs.recordTest({ ...report, fixture: summaryFixture('a'.repeat(64)).fixture });
  expect(tests.checked(target)).toBeNull();
  expect(() => service.request({ ...target, action: 'publish' })).toThrow('Fresh test');
  db.graphs.recordTest({ ...report, fixture: substituteFixture });
  expect(tests.checked(target)).toMatchObject({ fixture: substituteFixture });
  const card = db.publications.get(service.request({ ...target, action: 'publish' }).id);
  expect(card.content.connections).toEqual([]);
});
