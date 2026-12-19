import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgentHost, replayThreads, startAgentServer, type AgentServer } from '@flow/agent-host';
import { graphDigest } from '@flow/config';
import { openTeamStore, type TeamStore } from '@flow/db';
import { connectSteps, workflowDocument, type GraphNode } from '@flow/shared';
import { agentPool, startNodeBridge, teamRuns } from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../agent-host/fixtures/replay.json'), 'utf8')) as { turns: { duration?: number }[] };
// The stand keeps a thread long enough for two runs to meet; tests need no such wait.
fixture.turns[0]!.duration = 300;
const report = 'Тестовые ошибки сгруппированы: две повторяют сбой оплаты, одна связана с таймаутом корзины.';
const nodeToken = 'n'.repeat(48);
const hostToken = 'h'.repeat(48);
const engineId = 'wf-agent';
const hook = 'flow-graph-' + randomUUID();

let root: string;
let store: TeamStore;
let host: AgentServer;
let bridge: Awaited<ReturnType<typeof startNodeBridge>>;
let executions: Map<string, { workflowId: string; status: string }>;
let next: number;
let failing = false;
const hostEvents: { event: string; data?: Record<string, unknown> }[] = [];
const coreEvents: string[] = [];

function graph() {
  const nodes: GraphNode[] = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } },
    { id: 'message', name: 'Черновик сообщения', type: 'draft', position: [250, 0], parameters: { channel: 'billing' } },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-agent', name: 'Агент на стенде', project: 'billing', deployment: 'team',
    trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
const api = {
  async request(method: string, path: string) {
    if (method === 'GET' && path === 'workflows/' + engineId)
      return { id: engineId, active: true, nodes: [{ type: 'n8n-nodes-base.webhook', parameters: { path: hook } }] };
    const execution = /^executions\/(\d+)$/.exec(path);
    if (method === 'GET' && execution && executions.has(execution[1]!)) return { id: Number(execution[1]), ...executions.get(execution[1]!) };
    throw new Error('n8n 404');
  },
};
const webhook: typeof fetch = async input => {
  expect(String(input)).toBe('http://n8n-main:5678/webhook/' + hook);
  if (failing) return new Response(null, { status: 500 });
  const id = String(next++);
  executions.set(id, { workflowId: engineId, status: 'running' });
  return Response.json({ executionId: id });
};
function step(body: Record<string, unknown>, token = nodeToken) {
  return fetch('http://127.0.0.1:' + bridge.port + '/v1/step', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-node': token }, body: JSON.stringify(body) });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-runs-'));
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  store = openTeamStore(join(root, 'state', 'team.db'), { migrationsFolder: migrations });
  executions = new Map();
  next = 41;
  failing = false;
  hostEvents.length = 0;
  coreEvents.length = 0;
  const user = { id: store.userId('Анна'), name: 'Анна' };
  const { device } = store.enroll(store.issueCode(user, 24), 'MacBook')!;
  const document = graph();
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId, deviceId: device.id, owner: user.id });
  const agents = createAgentHost({ hostId: 'stand-agent', slots: 1, computerUse: false, platform: 'linux', codexVersion: '0.179.0',
    mode: 'replay', leaseMs: 60_000, runner: replayThreads({ home: root, cwd: root, version: '0.179.0', fixture }),
    logger: { log: (_level, event, _msg, context) => { hostEvents.push({ event, data: context?.data }); } } });
  host = await startAgentServer({ host: agents, token: hostToken, listen: { host: '127.0.0.1', port: 0 },
    logger: { log: (_level, event, _msg, context) => { hostEvents.push({ event, data: context?.data }); } } });
  const logger = { log: (_level: string, event: string) => { coreEvents.push(event); } };
  const pool = agentPool([{ id: 'stand-agent', origin: 'http://127.0.0.1:' + host.port, token: hostToken }], logger, { retryMs: 50 });
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: pool, logger, transport: webhook });
  bridge = await startNodeBridge({ port: 0, host: '127.0.0.1', token: nodeToken, runs, logger });
});
afterEach(async () => {
  await bridge.close();
  await host.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

it('runs the agent step of two runs on one slot, one after the other, with the recorded thread', async () => {
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} }, transport: webhook });
  const first = await runs.dispatch('stand-agent');
  const second = await runs.dispatch('stand-agent');
  expect(store.run(first.runId)).toMatchObject({ workflowId: 'stand-agent', engineId, executionId: first.executionId });
  const answers = await Promise.all([first, second].map(run =>
    step({ runId: run.runId, executionId: run.executionId, kind: 'agent', nodeId: 'summary' })));
  expect(answers.map(item => item.status)).toEqual([200, 200]);
  for (const [i, answer] of answers.entries())
    expect(await answer.json()).toEqual({ runId: [first, second][i]!.runId, outcome: 'next', report });
  const granted = hostEvents.filter(item => item.event === 'agent.lease.granted').map(item => item.data!.busy as number);
  expect(granted).toHaveLength(2);
  expect(Math.max(...granted)).toBe(1);
  expect(hostEvents.some(item => item.event === 'agent.lease.refused' && item.data!.reason === 'slots')).toBe(true);
  expect(hostEvents.filter(item => item.event === 'agent.lease.released')).toHaveLength(2);
  expect(coreEvents.filter(event => event === 'team.run.step')).toHaveLength(2);
});

it('refuses steps the core cannot vouch for', async () => {
  const dispatchLog: { event: string; run: string }[] = [];
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), transport: webhook,
    logger: { log: (_level, event, _msg, context) => { dispatchLog.push({ event, run: context?.data?.run as string }); } } });
  const run = await runs.dispatch('stand-agent');
  const base = { runId: run.runId, executionId: run.executionId, kind: 'agent', nodeId: 'summary' };
  expect((await step(base, 'x'.repeat(48))).status).toBe(403);
  expect((await step({ ...base, extra: 1 })).status).toBe(400);
  expect((await step({ ...base, runId: randomUUID() })).status).toBe(404);
  expect((await step({ ...base, nodeId: 'message' })).status).toBe(404);
  expect((await step({ runId: run.runId, executionId: run.executionId, kind: 'publish' })).status).toBe(501);
  executions.set('99', { workflowId: 'another-workflow', status: 'running' });
  expect((await step({ ...base, executionId: '99' })).status).toBe(409);
  executions.set('98', { workflowId: engineId, status: 'running' });
  expect((await step({ ...base, executionId: '98' })).status).toBe(409);
  // The bound execution has ended: an old execution number cannot start new threads.
  executions.set(run.executionId, { workflowId: engineId, status: 'success' });
  expect((await step(base)).status).toBe(409);
  executions.set(run.executionId, { workflowId: engineId, status: 'running' });
  // A start that failed leaves a run nobody can claim.
  failing = true;
  await expect(runs.dispatch('stand-agent')).rejects.toThrow();
  failing = false;
  const failed = dispatchLog.find(item => item.event === 'team.run.failed')!.run;
  expect(store.run(failed)).toMatchObject({ status: 'failed', executionId: null });
  expect((await step({ ...base, runId: failed })).status).toBe(409);
  const document = graph();
  const current = store.publication('stand-agent')!;
  store.savePublication({ ...current, version: { revision: 2, digest: graphDigest(document), graph: document }, stage: 'applied' });
  expect((await step(base)).status).toBe(409);
  expect(hostEvents.some(item => item.event === 'agent.lease.granted')).toBe(false);
});

it('runs each step once: a repeated call is refused after the thread finished', async () => {
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} }, transport: webhook });
  const run = await runs.dispatch('stand-agent');
  const base = { runId: run.runId, executionId: run.executionId, kind: 'agent', nodeId: 'summary' };
  expect((await step(base)).status).toBe(200);
  expect((await step(base)).status).toBe(409);
  expect(hostEvents.filter(item => item.event === 'agent.thread.started')).toHaveLength(1);
});

it('gives the slot back when the worker stops waiting', async () => {
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} }, transport: webhook });
  const run = await runs.dispatch('stand-agent');
  const leaving = new AbortController();
  const request = fetch('http://127.0.0.1:' + bridge.port + '/v1/step', { method: 'POST', signal: leaving.signal,
    headers: { 'content-type': 'application/json', 'x-flow-node': nodeToken },
    body: JSON.stringify({ runId: run.runId, executionId: run.executionId, kind: 'agent', nodeId: 'summary' }) });
  await expect.poll(() => hostEvents.some(item => item.event === 'agent.thread.started')).toBe(true);
  leaving.abort();
  await expect(request).rejects.toThrow();
  await expect.poll(() => hostEvents.some(item => item.event === 'agent.lease.released')).toBe(true);
  expect(hostEvents.some(item => item.event === 'agent.thread.interrupted')).toBe(true);
});
