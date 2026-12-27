import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRunQueue, type RunQueue } from '@flow/engine';
import { createRedactor } from '@flow/logging';
import { toolAuthority } from '@flow/mcp';
import { summaryGraph, toolAlias, type GraphAgentTask, type StepKind, type ToolCard } from '@flow/shared';
import { callSteps } from './call-step';
import { graphRuns } from './graph-run';
import { programFile, serverFixture, type ServerFixture } from './mcp-fixture';
import { callNews } from './stored-calls';
import { externalTools, type ExternalTools } from './tool-access';
import { workflowCatalog } from './workflow-catalog';

// S8-06: a real queue, real records and a real server; n8n and Codex are stand-ins.
const session = randomUUID(), execution = '41';
const endpoint = 'http://127.0.0.1:4200/webhook-waiting/41?signature=' + 'a'.repeat(64);
let app: ServerFixture, external: ExternalTools, queue: RunQueue, authority: ReturnType<typeof toolAuthority>;
let engine: 'running' | 'waiting' | 'success' | 'canceled';
const resumed = vi.fn(async () => { engine = 'running'; });
/** What the agent does in each of its turns. */
let turns: ((tool: (name: string, args: object) => Promise<unknown>, task: GraphAgentTask) => Promise<string>)[];
const inputs: string[] = [];

beforeEach(async () => {
  app = await serverFixture({ mode: 'live' });
  app.write(programFile('docs', '--notes', join(app.home, 'notes')));
  await app.act('connect');
  const { db } = app;
  engine = 'running';
  inputs.length = 0;
  resumed.mockClear();
  external = externalTools({ home: app.home, db, servers: app.servers, redactor: app.redactor, owner: app.user, reviewed: vi.fn(), changed: vi.fn(), permissionsChanged: vi.fn(), ready: () => true,
    current: subject => ['running', 'waiting'].includes(db.runs.get(subject.runId!).status), decided: result => waits.decided(result) });
  authority = toolAuthority({ operations: () => ({}), external: external.operations, isolated: () => true, policy: () => 'deny', sensitive: () => false, audit: vi.fn(), current: () => true });
  const waits = callSteps({ db, queue: () => queue, calls: { waiting: external.waiting, drop: external.endRun }, redactor: createRedactor(), log: vi.fn() });
  const catalog = workflowCatalog(app.home, db.graphs, createRedactor());
  const source = summaryGraph('daily', 'billing-api', 'billing');
  const graph = { ...source, nodes: source.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers: ['docs'] } } : node) };
  const { revision, digest } = catalog.save({ graph, expected: null });
  db.graphs.apply('daily', { revision, digest }, 'active');
  const runs = graphRuns(catalog, async (task, _signal, job) => {
    inputs.push(task.input);
    const threadId = randomUUID();
    const { lease, release } = authority.issue({ port: 1, token: '1'.repeat(64) }, { session, threadId, account: app.user(), role: task.role, runId: job!.runId, workflowId: job!.workflowId });
    const turn = turns.shift();
    if (!turn) throw new Error('One turn too many');
    try {
      return { threadId, model: task.model, report: await turn(async (name, args) => {
        const answer = await authority.respond({ ticket: randomUUID(), grantToken: lease.grantToken, session, threadId, call: { name: toolAlias('docs', name), arguments: { ...args } } });
        return answer.type === 'output' ? answer.data : answer.type;
      }, task) };
    } finally { release(); }
  }, () => undefined, vi.fn(), () => undefined, () => true, undefined, undefined,
  { recent: () => [], connection: () => ({ kind: 'sentry' }) as never, comment: () => undefined, note: () => '', area: {} as never }, undefined, undefined, waits);
  queue = createRunQueue({ store: db.runs, slots: 1, interval: 20, ...runs });
  queue.connect({ port: 4200, request: vi.fn(async (_method: string, path: string) => path.endsWith('/stop') ? {} : { id: execution, workflowId: 'daily-copy', status: engine }) as never,
    webhook: vi.fn(async () => ({ executionId: execution })) as never, resume: resumed as never },
  [{ id: 'daily-copy', path: 'x', name: 'daily', version: { revision, digest }, canStart: () => true }]);
});
afterEach(async () => { await queue.close(); external.reset(); authority.clear(); await app.close(); });

const cards = () => external.handlers['inbox.tools']!({ generation: 7 }) as ToolCard[];
const decide = ({ id, version, digest }: ToolCard, decision: 'approve' | 'reject') => external.handlers['inbox.decideTool']!({ generation: 7, id, version, digest, decision });
async function started() {
  const version = app.db.graphs.applied('daily')!;
  const { run } = queue.enqueue('daily', { source: 'manual', time: new Date().toISOString(), title: 'Сводка', key: randomUUID(), project: 'billing-api' }, 0, { revision: version.revision, digest: version.digest });
  await vi.waitFor(() => expect(app.db.runs.binding(run.id).executionId).toBe(execution));
  const perform = (kind: StepKind, nodeId: string, resumeUrl?: string) => queue.perform({ runId: run.id, executionId: execution, kind: kind as never, nodeId, resumeUrl });
  const node = (type: string) => app.db.graphs.get('daily', version.revision).graph.nodes.find(item => item.type === type)!.id;
  await vi.waitFor(() => expect(app.db.runs.detail(run.id).steps[0]).toMatchObject({ status: 'completed' }));
  await perform('collect', node('collect'));
  return { id: run.id, perform, node, status: () => app.db.runs.get(run.id).status };
}
const call = (target: string) => ({ target, text: 'Проверить' });

it('parks an agent step whose call waits for the person and finishes it with what came of the call', async () => {
  turns = [
    async tool => {
      expect(await tool('add_comment', call('PAY-241'))).toMatchObject({ status: 'waiting' });
      expect(await tool('add_comment', call('PAY-242'))).toMatchObject({ status: 'waiting' });
      return 'Два комментария ждут решения.';
    },
    async tool => {
      expect(await tool('search', { query: 'PAY-241' })).toMatchObject({ untrustedText: expect.stringContaining('PAY-241') });
      return 'Один комментарий добавлен, второй отклонён.';
    },
  ];
  const run = await started();
  expect(await run.perform('agent', run.node('agent'), endpoint)).toEqual({ runId: run.id, outcome: 'waiting' });
  engine = 'waiting';
  await vi.waitFor(() => expect(run.status()).toBe('waiting'));
  // The slot is free for other runs meanwhile.
  expect(queue.occupancy()).toMatchObject({ running: [], waiting: [{ id: run.id }] });
  const [first, second] = cards();
  expect(first!.toolRequest).toMatchObject({ runId: run.id, workflow: 'daily', project: 'billing-api' });
  decide(first!, 'approve');
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: 'done' }));
  expect(inputs).toHaveLength(1);
  decide(second!, 'reject');
  await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce());
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toContain('Два комментария ждут решения.');
  expect(inputs[1]).toContain('Человек разрешил карточку ' + first!.id);
  expect(inputs[1]).toContain('Человек отклонил карточку ' + second!.id);
  expect(app.db.runs.detail(run.id).steps.at(-1)).toMatchObject({ kind: 'agent', status: 'completed', summary: 'Один комментарий добавлен, второй отклонён.' });
  expect(app.db.runs.output(run.id, app.db.runs.detail(run.id).steps.at(-1)!.id)).toBe('Один комментарий добавлен, второй отклонён.');
  await run.perform('compose', run.node('draft'));
  engine = 'success';
  await vi.waitFor(() => expect(run.status()).toBe('completed'));
});

it('withdraws the cards of a run that was cancelled and calls nothing for it', async () => {
  turns = [async tool => { await tool('add_comment', call('PAY-241')); return 'Ждёт.'; }];
  const run = await started();
  await run.perform('agent', run.node('agent'), endpoint);
  engine = 'waiting';
  await vi.waitFor(() => expect(run.status()).toBe('waiting'));
  const [card] = cards();
  engine = 'canceled';
  queue.cancel(run.id);
  await vi.waitFor(() => expect(cards()).toEqual([]));
  expect(decide(card!, 'approve')).toEqual({ result: 'gone' });
  expect(resumed).not.toHaveBeenCalled();
});

it('refuses to park without the address of this execution', async () => {
  turns = [async tool => { await tool('add_comment', call('PAY-241')); return 'Ждёт.'; }];
  const run = await started();
  await expect(run.perform('agent', run.node('agent'))).rejects.toThrow('Unexpected wait');
  await vi.waitFor(() => expect(run.status()).toBe('failed'));
  expect(cards()).toEqual([]);
});

it('tells an agent and a person the same about every end of a card', () => {
  const card = { id: randomUUID(), outcome: { reason: 'timeout' }, toolRequest: { target: { tool: 'add_comment' }, server: 'Задачи' } } as unknown as ToolCard;
  expect(callNews({ card, subject: {} as never, status: 'unknown' })).toMatchObject({ go: true, text: expect.stringContaining('Не повторяй'), shown: expect.stringContaining('Проверьте на сервере') });
});
