import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgentHost, replayThreads, startAgentServer, type AgentServer } from '@flow/agent-host';
import { graphDigest } from '@flow/config';
import { openTeamStore, type TeamStore } from '@flow/db';
import { connectSteps, teamOverview, workflowDocument, type GraphNode } from '@flow/shared';
import { agentPool, publications, startNodeBridge, startTeamServer, teamOverviews, teamRuns } from '../src/index.js';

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

it('keeps the draft on the server without sending it and hands the started event to the step (S5-15)', async () => {
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} }, transport: webhook });
  const runId = randomUUID();
  const run = await runs.dispatch('stand-agent', { runId, input: 'sentry · issue.created · billing · Повторная оплата' });
  expect(run.runId).toBe(runId);
  expect(store.run(runId)?.input).toBe('sentry · issue.created · billing · Повторная оплата');
  const base = { runId, executionId: run.executionId, kind: 'compose', nodeId: 'message' };
  // The graph has no «Сбор событий» step under this id.
  expect((await step({ ...base, kind: 'collect' })).status).toBe(404);
  const draft = await step(base);
  expect(draft.status).toBe(200);
  expect(await draft.json()).toEqual({ runId, outcome: 'next', report: 'Черновик для канала billing сохранён на сервере. Отправка не выполнялась.' });
  expect((await step(base)).status).toBe(409);
  expect((await step({ ...base, nodeId: 'summary' })).status).toBe(404);
  expect(coreEvents).toContain('team.run.internal');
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
  // A worker that leaves is a warning, never a core error (S5-13).
  await expect.poll(() => coreEvents.includes('team.bridge.left')).toBe(true);
  expect(coreEvents).not.toContain('team.bridge.failed');
});

it('follows runs in n8n and shows their owner the slots, the step and the agent machine (S5-10)', async () => {
  const pool = agentPool([{ id: 'stand-agent', origin: 'http://127.0.0.1:' + host.port, token: hostToken }], { log() {} }, { retryMs: 50 });
  const execution = async (id: string) => executions.get(id)?.status;
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: pool, logger: { log() {} }, transport: webhook, execution });
  const done = await runs.dispatch('stand-agent');
  const lost = await runs.dispatch('stand-agent');
  const open = await runs.dispatch('stand-agent');
  expect((await step({ runId: done.runId, executionId: done.executionId, kind: 'agent', nodeId: 'summary' })).status).toBe(200);
  executions.get(done.executionId)!.status = 'success';
  executions.delete(lost.executionId);
  executions.get(open.executionId)!.status = 'waiting';
  expect(await runs.refresh()).toBe(2);
  // Checked runs wait for the next pass; nothing changes in between.
  expect(await runs.refresh()).toBe(0);

  const anna = store.userId('Анна');
  const { token } = store.enroll(store.issueCode({ id: anna, name: 'Анна' }, 24), 'Второй ноутбук')!;
  const boris = store.enroll(store.issueCode({ id: store.userId('Борис'), name: 'Борис' }, 24), 'Ноутбук Бориса')!.token;
  const server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port: 0 }, tls: null, enrollmentHours: 24,
    n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n-api}' } }, store, logger: { log() {} }, version: '0.1.0',
    overview: teamOverviews({ store, engine: { workers: 1, concurrency: 2 }, agents: pool }),
    publications: publications({ store, home: root, engine: {
      install: async () => { throw new Error('unused'); }, active: async () => true, activate: async () => {}, clear: async () => {} } }) });
  try {
    const read = async (device: string) => {
      const response = await fetch('http://127.0.0.1:' + server.port + '/v1/runs', { headers: { authorization: 'Bearer ' + device } });
      expect(response.status).toBe(200);
      return teamOverview.parse(await response.json());
    };
    const view = await read(token);
    expect(view.server).toBe(store.server);
    expect(view.engine).toEqual({ workers: 1, slots: { busy: 0, total: 2 } });
    expect(view.agents).toEqual({ hosts: 1, online: 1, slots: { busy: 0, total: 1 } });
    expect(view.runs.map(run => [run.id, run.phase])).toEqual(expect.arrayContaining([
      [done.runId, 'completed'], [lost.runId, 'interrupted'], [open.runId, 'waiting']]));
    expect(view.runs.find(run => run.id === done.runId)).toMatchObject({ name: 'Агент на стенде', step: 'Сводка агента', host: 'stand-agent' });
    expect(view.totals).toMatchObject({ completed: 1, interrupted: 1, waiting: 1, running: 0 });
    // Another user sees the server's slots but none of these runs.
    expect((await read(boris)).runs).toEqual([]);
    expect((await fetch('http://127.0.0.1:' + server.port + '/v1/runs')).status).toBe(401);
  } finally { await server.close(); }
});

it('never lets one execution hold up the others and stops the steps of an ended run (S5-10)', async () => {
  let clock = Date.now();
  const broken = new Set<string>();
  const execution = async (id: string) => {
    if (broken.has(id)) throw new Error('n8n 500');
    return executions.get(id)?.status;
  };
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} },
    transport: webhook, execution, now: () => clock });
  const poison = await runs.dispatch('stand-agent');
  const odd = await runs.dispatch('stand-agent');
  const fine = await runs.dispatch('stand-agent');
  broken.add(poison.executionId);
  executions.get(odd.executionId)!.status = 'unknown';
  executions.get(fine.executionId)!.status = 'success';
  expect(await runs.refresh()).toBe(1);
  expect(store.run(fine.runId)?.phase).toBe('completed');
  expect(store.run(poison.runId)?.phase).toBe('running');
  expect(store.run(odd.runId)?.phase).toBe('running');
  // The checked runs wait for the next pass (the store's own test fails records never bound).
  expect(store.dueRuns(clock - 5_000, 20)).toEqual([]);
  clock += 61_000;
  broken.clear();
  executions.get(poison.executionId)!.status = 'error';
  expect(await runs.refresh()).toBe(1);
  expect(store.run(poison.runId)?.phase).toBe('failed');
  // A run that ended takes no more steps.
  const answer = await step({ runId: poison.runId, executionId: poison.executionId, kind: 'agent', nodeId: 'summary' });
  expect(answer.status).toBe(409);
});

it('interrupts runs a worker crash, a core crash or age has ended, and never repeats their thread (S5-13)', async () => {
  let clock = Date.now();
  const execution = async (id: string) => executions.get(id)?.status;
  const runs = teamRuns({ store, api, origin: 'http://n8n-main:5678', agents: agentPool([], { log() {} }), logger: { log() {} },
    transport: webhook, execution, now: () => clock });
  const crashed = await runs.dispatch('stand-agent');
  const lost = await runs.dispatch('stand-agent');
  const aged = await runs.dispatch('stand-agent');
  // n8n marks the execution of a killed worker as crashed once its job stalls.
  executions.get(crashed.executionId)!.status = 'crashed';
  // The core died while the agent step of this run ran: at start the run is interrupted.
  expect(store.claimStep(lost.runId, 'summary')).toBe(true);
  expect(store.recoverSteps()).toBe(1);
  expect(store.run(lost.runId)?.phase).toBe('interrupted');
  executions.get(lost.executionId)!.status = 'error';
  executions.get(aged.executionId)!.status = 'waiting';
  expect(await runs.refresh()).toBe(1);
  expect(store.run(crashed.runId)?.phase).toBe('interrupted');
  expect(store.run(lost.runId)?.phase).toBe('interrupted');
  expect(store.run(aged.runId)?.phase).toBe('waiting');
  clock += 86_400_000 + 60_000;
  expect(await runs.refresh()).toBe(1);
  expect(store.run(aged.runId)?.phase).toBe('interrupted');
  // No interrupted run takes its step again, whatever n8n retries.
  for (const run of [crashed, lost, aged])
    expect((await step({ runId: run.runId, executionId: run.executionId, kind: 'agent', nodeId: 'summary' })).status).toBe(409);
  expect(hostEvents.some(item => item.event === 'agent.thread.started')).toBe(false);
});
