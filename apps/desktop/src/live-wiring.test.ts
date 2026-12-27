import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import type { N8nApi } from '@flow/engine';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { connectSteps, sameRevision, type AccessSettings, type GraphAgentTask, type WorkflowDocument, type WorkflowTestReport } from '@flow/shared';
import { processMemories } from './process-memory';
import { createProcesses } from './processes';
import { examples, processScope } from './repositories';
import { substituteFixture } from './substitute';
import { summaryFixture, testedProfiles } from './summary';

// S8-04: the core of the released application, without anything of the training profile. Only the edges are replaced:
// Electron, n8n and the Codex threads. Every test names a default that used to fall back to training data.
vi.mock('electron', () => ({
  app: { isPackaged: false }, BrowserWindow: class {}, session: {}, shell: {},
  powerMonitor: { on: vi.fn(), off: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: vi.fn(), isStarted: () => false },
}));

const user = 'a'.repeat(64);
const quiet = async (): Promise<never> => { throw new Error('Not expected'); };
let home: string, db: Storage, core: Awaited<ReturnType<typeof createProcesses>>;
let memories: ReturnType<typeof processMemories>, config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>;
const answer = vi.fn(async (task: GraphAgentTask) => ({ threadId: randomUUID(), model: task.model, report: 'Три задачи на сегодня.' }));
const executions = new Map<string, string>(), copies = new Map<string, { id: string; name: string; active: boolean }>();
const api = {
  port: 4234, resume: vi.fn(async () => {}),
  async request(method: string, path: string, value?: { name: string }) {
    const [kind, id, action] = path.split('/');
    if (kind === 'executions') return { id, workflowId: executions.get(id!), status: 'running' };
    if (!id) {
      if (method === 'GET') return { data: [...copies.values()].filter(copy => copy.active) };
      const copy = { id: 'w' + copies.size, name: value!.name, active: false };
      copies.set(copy.id, copy);
      return { ...copy };
    }
    const copy = copies.get(id)!;
    if (action) copy.active = action === 'activate';
    return { ...copy };
  },
  async webhook() {
    const executionId = String(executions.size + 1);
    executions.set(executionId, [...copies.keys()].at(-1)!);
    return { executionId };
  },
};

beforeEach(async () => {
  for (const [name, value] of Object.entries({ QA_MAIL: null, TEST_TRANSCRIPT: 'a'.repeat(64), QA_REPLAY: false })) vi.stubGlobal(name, value);
  executions.clear();
  copies.clear();
  answer.mockClear();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-wiring-')));
  config = createConfigService(home, vi.fn());
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  const account = { owner: () => user, sessionId: () => 'session', checkWatch: quiet, wrote: () => [], decided: vi.fn() };
  memories = processMemories(home, db, account, redactor, logs, vi.fn());
  core = await createProcesses(db, logs, vi.fn(), redactor, home, quiet, quiet, quiet as never, answer as never, () => undefined, vi.fn(), quiet, vi.fn(),
    account as never, vi.fn(), memories, undefined, undefined, undefined, undefined, undefined,
    { home, looks: () => false, program: () => 'ask', choices: () => [], readable: () => [], attention: vi.fn(), window: () => undefined, dialog: quiet as never,
      reader: { read: quiet, panels: quiet, perimeter: quiet, inside: quiet } });
});
afterEach(async () => {
  await core.close();
  await config.close();
  await logs.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const nodes: WorkflowDocument['nodes'] = [
  { id: 'plan', name: 'План', type: 'agent', position: [0, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Составь план дня.' } },
  { id: 'result', name: 'Результат', type: 'draft', position: [250, 0], parameters: { channel: 'run' } },
];
const plan: WorkflowDocument = { schemaVersion: 1, id: 'plan', name: 'План дня', project: 'personal', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) };

async function step(runId: string, kind: string, nodeId?: string) {
  const { port, token } = core.engine.bridge;
  const response = await fetch('http://127.0.0.1:' + port + '/v1/step', { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-node': token },
    body: JSON.stringify({ runId, executionId: String(executions.size), kind, ...(nodeId && { nodeId }) }) });
  return response.ok ? await response.json() as { outcome: string } : { outcome: 'refused ' + response.status };
}

it('never writes the payment rule of the training into the database of a person', () => {
  expect(db.routing.list()).toEqual([]);
  expect(core.handlers['rules.list']!()).toEqual([]);
});

it.each([
  { source: 'jira', target: 'PAY-241', condition: { event: 'issue.status', value: 'Done' } },
  { source: 'gitlab', target: 'mr-17', condition: { event: 'mr.comment' } },
  { source: 'sentry', target: '241', condition: { event: 'issue.regression' } },
])('does not watch the recorded object $target of the training', async watch => {
  const input = { ...watch, project: 'billing', repeat: false, action: { kind: 'notify' }, onExpiry: 'notify' };
  expect(() => core.handlers['watches.create']!({ generation: 1, input } as never)).toThrow('Unavailable object');
  // The chat names an address or a tool (S8-10): the old form has no way in.
  const tool = core.tools.watch_create!;
  await expect((async () => tool.run(tool.parse(input), { decision: 'allow', signal: new AbortController().signal, check: () => {},
    subject: { session: 'session', account: user, threadId: randomUUID(), role: 'chat', area: 'personal' } } as never))()).rejects.toThrow();
  expect(core.handlers['watches.list']!({ generation: 1 })).toEqual([]);
});

it('shows an observation of a company system as stopped', () => {
  const file = new Database(join(home, 'flow.db'), { fileMustExist: true }), id = randomUUID(), now = Date.now();
  const item = { id, revision: 1, status: 'waiting', creator: 'user', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(),
    source: 'jira', project: 'pay', target: 'PAY-12', condition: { event: 'issue.status', value: 'Done' }, action: { kind: 'notify' }, onExpiry: 'notify', repeat: false };
  file.prepare(`INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,'live','jira','PAY-12',?,?)`).run(id, user, now + 86_400_000, JSON.stringify(item));
  file.close();
  expect(core.handlers['watches.list']!({ generation: 1 })).toEqual([expect.objectContaining({ id, target: 'PAY-12', status: 'cancelled' })]);
});

it('checks a process on made-up data and does not count a report on the training fixture', async () => {
  const { revision, digest } = await core.handlers['workflows.saveDraft']!({ graph: plan, expected: null }) as { revision: number; digest: string };
  const target = { id: plan.id, version: { revision, digest } };
  expect(core.handlers['workflows.validate']!(plan)).toEqual({ ok: true, fixture: substituteFixture });
  const report: WorkflowTestReport = { ...target, testId: randomUUID(), executionId: '1', ok: true, sent: 0, events: 0, finishedAt: new Date().toISOString(),
    steps: nodes.map(node => node.id), summary: 'План', profiles: testedProfiles(plan, db.getSettings('codex').presets), fixture: summaryFixture('a'.repeat(64)).fixture };
  db.graphs.recordTest(report);
  expect(core.handlers['workflows.lastTest']!(target)).toBeNull();
  db.graphs.recordTest({ ...report, fixture: substituteFixture });
  expect(core.handlers['workflows.lastTest']!(target)).toMatchObject({ fixture: substituteFixture });
});

it('runs a published process with the live executor: the result stays in the run, and no training report is made', async () => {
  const { revision, digest } = await core.handlers['workflows.saveDraft']!({ graph: plan, expected: null }) as { revision: number; digest: string };
  const version = { revision, digest }, target = { id: plan.id, version };
  db.graphs.recordTest({ ...target, testId: randomUUID(), executionId: '1', ok: true, sent: 0, events: 0, finishedAt: new Date().toISOString(),
    steps: nodes.map(node => node.id), summary: 'План', profiles: testedProfiles(plan, db.getSettings('codex').presets), fixture: substituteFixture });
  await core.engine.onReady(api as unknown as N8nApi);
  const { id } = await core.handlers['workflows.requestPublication']!({ ...target, action: 'publish' }) as { id: string };
  const card = (core.handlers['inbox.publications']!() as { id: string; version: number; digest: string }[]).find(item => item.id === id)!;
  await core.handlers['inbox.decidePublication']!({ id, version: card.version, digest: card.digest, decision: 'approve' });
  await vi.waitFor(() => expect(core.handlers['workflows.get']!(plan.id)).toMatchObject({ deployment: 'ready' }), { timeout: 4000 });
  const { runId } = await core.handlers['runs.start']!({ workflowId: plan.id, version }) as { runId: string };
  await vi.waitFor(() => expect(db.runs.get(runId).status).toBe('running'), { timeout: 4000 });
  expect(await step(runId, 'agent', 'plan')).toMatchObject({ outcome: 'next' });
  expect(await step(runId, 'compose', 'result')).toMatchObject({ outcome: 'next' });
  // The training executor refuses the place «run» and gives an agent the recorded errors instead of the start of this run.
  expect(answer.mock.calls[0]![0].input).toContain('Событие прогона (данные)');
  expect(answer.mock.calls[0]![0].input).not.toMatch(/PAY-241|billing/);
  expect(db.runs.detail(runId).steps.at(-1)).toMatchObject({ kind: 'compose', summary: 'Итог готов' });
  expect(sameRevision(db.runs.get(runId).version, version)).toBe(true);
});

it('gives no process the code of a training repository', () => {
  const target = examples[0]!;
  db.repos.save({ id: target.id, remote: target.remote, source: 'clone', perimeter: false, enabled: true, defaultBranch: 'main', setup: '', test: 'pnpm test',
    links: target.links, agents: ['analyst'], workflows: [plan.id] }, null, db.access.epoch());
  expect(processScope(db, plan.id)).toMatchObject({ code: false });
  expect(core.handlers['repos.list']!({ generation: 1 })).toMatchObject({ targets: [], projects: [] });
});

it('starts and offers no «Разбор ошибок» without its repository, and never works in the training copy', async () => {
  await core.engine.onReady(api as unknown as N8nApi);
  expect(core.handlers['workflows.list']!()).toEqual([]);
  await expect(core.handlers['runs.start']!({ workflowId: 'sentry-fix' })).rejects.toThrow('Disabled workflow');
});

const call = async (name: keyof typeof core.tools, input: Record<string, unknown>, subject: object) => core.tools[name]!.run(core.tools[name]!.parse(input),
  { decision: 'allow', signal: new AbortController().signal, check: () => {}, subject: { session: 'session', account: user, threadId: randomUUID(), ...subject } } as never);

it('offers a chat the process, run and note tools, and none that read a company system', async () => {
  expect(Object.keys(core.tools)).toEqual(expect.arrayContaining(['workflow_list', 'workflow_create', 'workflow_test', 'workflow_publish',
    'node_search', 'execution_list', 'workflow_run', 'memory_search', 'memory_propose', 'watch_create', 'watch_list']));
  expect(Object.keys(core.tools).filter(name => /trace|grafana|elastic|kibana|metric/.test(name))).toEqual([]);
  expect(await call('workflow_create', { graph: plan }, { role: 'chat' })).toMatchObject({ id: 'plan', revision: 1 });
  expect(JSON.stringify(await call('workflow_list', {}, { role: 'chat' }))).toContain('План дня');
  const { tools } = core.handlers['settings.access']!() as AccessSettings;
  expect(tools.find(item => item.role === 'chat' && item.name === 'workflow_create')).toMatchObject({ effective: 'allow' });
});

it('gives a running step its notes without their code: a process of the released application has no repository', async () => {
  const { revision, digest } = await core.handlers['workflows.saveDraft']!({ graph: plan, expected: null }) as { revision: number; digest: string };
  db.graphs.apply(plan.id, { revision, digest }, 'active');
  const scope = { kind: 'agent', key: 'analyst' } as const, { library } = memories.session();
  library.change(scope, library.snapshot(scope).revision, 'm-total', { id: 'm-total', scope, category: 'lesson', by: 'user',
    text: 'Сумма без начального значения падает: `items.reduce(add)`', source: { kind: 'file', id: 'total', internal: false, external: 'unknown' },
    pinned: true, expiresAt: null, confirmedAt: '2026-12-01T00:00:00.000Z', confirmedBy: 'user' });
  const { run } = db.runs.enqueue(plan.id, { source: 'manual', project: 'personal', title: 'Проверка', time: new Date().toISOString(), key: randomUUID() }, 0, { revision, digest });
  const subject = { role: 'analyst', workflowId: plan.id, runId: run.id };
  await expect(call('memory_search', { query: 'сумма' }, subject)).rejects.toThrow();
  db.runs.claim(2, [plan.id]);
  db.runs.begin(run.id, 'agent', 'plan');
  const found = JSON.stringify(await call('memory_search', { query: 'сумма' }, subject));
  expect(found).toContain('Сумма без начального значения');
  expect(found).not.toContain('reduce');
  await expect(call('memory_search', { query: 'сумма' }, { ...subject, role: 'reviewer' })).rejects.toThrow();
});
