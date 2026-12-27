import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openStorage } from '@flow/db';
import { createSentryPoller } from '@flow/integrations';
import { recordedSentry } from '../../connectors/dist/recordings.js';
import { connectSteps, graphOperation, summaryGraph } from '@flow/shared';
import { createRunQueue, edge, importVersion, setVersionActive, installWorkflow, openBridge, rehearsal, startSidecar, webhookNodes } from '@flow/engine';
import { createHost } from '../../codex-host/dist/host.js';

const packages = resolve('../../packages');
const home = await mkdtemp(join(tmpdir(), 'flow-nodes-'));
const profile = join(home, 'state/n8n');
const { n8n, node, codex } = JSON.parse(await readFile('../../versions.json', 'utf8'));
const values = new Map();
let host, storage, engine, queue, bridge;
const received = [];
const signatures = new Set();
async function checkToken(dir, token) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await checkToken(path, token);
    if (entry.isFile()) {
      const data = await readFile(path);
      assert.equal(data.includes(token), false, 'Resume token found on disk');
    }
  }
}
const sleepUntil = async (probe, seconds) => {
  for (let i = 0; i < seconds * 10; i++) {
    if (probe()) return;
    await delay(100);
  }
  throw new Error('Timed out waiting for local execution');
};
const nodeAt = (name, type, operation, index) => ({
  name, id: randomUUID(), type: 'CUSTOM.' + type, typeVersion: 1,
  parameters: operation ? { operation } : {}, position: [200 * index, 100],
});
const branches = (...names) => ({ main: names.map(name => name ? [{ node: name, type: 'main', index: 0 }] : []) });
function graph() {
  return {
    name: 'Flow nodes test',
    nodes: [
      ...webhookNodes('flow-probe-' + randomUUID()),
      nodeAt('Checkout', 'flowWorktree', 'checkout', 2),
      nodeAt('Develop', 'flowAgent', 'develop', 3),
      nodeAt('Review', 'flowAgent', 'review', 4),
      nodeAt('Verify', 'flowStep', 'verify', 5),
      nodeAt('Approval', 'flowApproval', '', 5),
      nodeAt('Decision', 'flowStep', 'decision', 6),
      nodeAt('Cleanup', 'flowWorktree', 'cleanup', 7),
    ],
    connections: {
      'Запуск': edge('Номер прогона'), 'Номер прогона': edge('Checkout'),
      Checkout: edge('Develop'), Develop: edge('Review'), Review: branches('Verify', 'Develop'), Verify: edge('Approval'),
      Approval: edge('Decision'), Decision: branches('Cleanup', 'Develop', 'Cleanup'),
    },
    settings: { executionOrder: 'v1' },
  };
}
try {
  for (const folder of ['workspace/chat', 'workspace/repos', 'workspace/worktrees', 'state/codex', 'backups']) {
    await mkdir(join(home, folder), { recursive: true });
  }
  storage = await openStorage(home, { mode: 'replay', migrationsFolder: join(packages, 'db/migrations') });
  const workflowFixture = JSON.parse(await readFile('../codex-host/test/fixtures/workflow.json', 'utf8'));
  host = createHost({
    cwd: join(home, 'workspace/chat'), home: join(home, 'state/codex'), version: codex,
    workflowFixture, transport: () => { throw new Error('No account transport allowed'); },
    post: message => received.push(message),
  });
  let injectFailure = false;
  let approved = false;
  const work = rehearsal({
    home,
    async agent(task) {
      if (injectFailure) throw new Error('Synthetic failure');
      const id = randomUUID();
      await host.handle({ method: 'workflow', id, task });
      const reply = received.find(entry => entry.id === id);
      assert.equal(reply?.type, 'workflow');
      return reply.answer;
    },
    async approval(run, value) {
      assert.equal(run.status, 'running');
      assert.match(value.diff, /preventDuplicateCharge/);
      assert.equal(value.tests.length, 2);
      assert.equal(value.round, 2);
    },
    decision: () => {
      assert.ok(approved);
      return { choice: 'approved' };
    },
  });
  queue = createRunQueue({ store: storage.runs, slots: 1, ...work, interval: 160 });
  queue.events.on('log', ({ event }) => console.log(event));
  bridge = await openBridge((request, signal) => queue.perform(request, signal));
  engine = startSidecar({
    runtime: {
      node: process.execPath, cli: join(packages, 'engine/.turbo/runtime/node_modules/n8n/bin/n8n'),
      extensions: join(packages, 'n8n-nodes-flow/dist/extensions'), version: n8n, nodeMajor: node,
      launcher: await readFile(join(packages, 'engine/runtime/launcher.cjs'), 'utf8'),
    },
    slots: 1, profile, bridge: bridge.credentials,
    vault: { get: async key => values.get(key), put: async (key, value) => { values.set(key, value); } },
    onStatus: status => console.log(status.state, status.reason ?? ''),
  });
  await sleepUntil(() => engine.api() || ['failed', 'unavailable'].includes(engine.status().state), 95);
  const api = engine.api();
  assert.ok(api);
  const resume = api.resume.bind(api);
  api.resume = async (execution, location, id, outcome) => {
    const url = new URL(location);
    assert.equal(url.origin, 'http://127.0.0.1:' + api.port);
    assert.equal(url.pathname, '/webhook-waiting/' + execution);
    assert.ok(/^[0-9a-zA-Z_-]{64}$/.test(url.searchParams.get('signature')));
    const signature = url.searchParams.get('signature');
    assert.equal(signatures.has(signature), false);
    signatures.add(signature);
    await checkToken(home, signature);
    const result = await resume(execution, location, id, outcome);
    await checkToken(home, signature);
    return result;
  };
  const installed = await installWorkflow(api, 'sentry-fix', graph());
  queue.connect(api, [installed]);
  const read = recordedSentry();
  const poller = createSentryPoller({
    minutes: 1, cursor: storage.sentry, publish: event => queue.enqueue('sentry-fix', event).run.id,
    read: async (cursor, inject) => {
      const page = await read(cursor, inject);
      return { ...page, issues: [...page.issues, ...page.issues] };
    },
    onError: () => assert.fail('Sentry sample unavailable'),
  });
  const [run] = await poller.poll();
  assert.ok(run);
  assert.equal(storage.runs.list().length, 1);
  assert.equal(storage.runs.get(run).event.issue.shortId, 'PAY-241');
  assert.deepEqual(await poller.poll(), []);
  await sleepUntil(() => ['waiting', 'failed', 'interrupted'].includes(storage.runs.get(run).status), 35);
  assert.equal(storage.runs.get(run).status, 'waiting');
  assert.equal((await readdir(join(home, 'workspace/worktrees'))).length, 1);
  assert.equal(received.length, 4);
  assert.equal(new Set(received.map(entry => entry.answer.threadId)).size, 4);
  assert.deepEqual(received.map(entry => entry.answer.model), [
    'replay-developer', 'replay-reviewer', 'replay-developer', 'replay-reviewer',
  ]);
  approved = true;
  queue.resume(run);
  await sleepUntil(() => ['completed', 'failed', 'interrupted'].includes(storage.runs.get(run).status), 15);
  assert.equal(storage.runs.get(run).status, 'completed');
  assert.deepEqual(await readdir(join(home, 'workspace/worktrees')), []);
  injectFailure = true;
  const [failed] = await poller.poll(true);
  await poller.close();
  assert.equal(storage.runs.list().length, 2);
  await sleepUntil(() => storage.runs.get(failed).status === 'failed', 12);
  await queue.reconcile();
  assert.deepEqual(await readdir(join(home, 'workspace/worktrees')), []);
  assert.deepEqual(await readdir(join(home, 'workspace/repos')), []);
  await queue.close();
  const replyGraph = summaryGraph('responses', 'billing-api', 'billing');
  replyGraph.nodes.splice(2, 0, { id: 'response', type: 'wait', name: 'Ответ', position: [430, 0],
    parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes: 1 } });
  replyGraph.connections = connectSteps(replyGraph.nodes);
  const version = { revision: 1, digest: 'c'.repeat(64) };
  const copy = await importVersion(api, { graph: replyGraph, ...version });
  await setVersionActive(api, copy.id, true);
  const branchesTaken = [], agentSteps = [];
  let parks = false;
  queue = createRunQueue({
    store: storage.runs, slots: 1, interval: 150,
    authorize({ request, previous }) {
      const node = replyGraph.nodes[previous.length - 1];
      return node?.id === request.nodeId && graphOperation(node) === request.kind;
    },
    async execute({ request }) {
      if (request.response) branchesTaken.push(request.response);
      // S8-06: an agent whose call on a server waits for the person parks its execution.
      if (request.kind === 'agent') agentSteps.push(request.nodeId);
      return { result: { runId: request.runId, outcome: request.kind === 'agent' && parks ? 'waiting' : 'next' } };
    },
  });
  queue.connect(api, [{ ...copy, canStart: () => true }]);
  for (const outcome of ['reply', 'timeout']) {
    const { run } = queue.enqueue(copy.name, { source: 'manual', key: randomUUID(), project: 'billing-api',
      title: 'Тест ожидания', time: new Date().toISOString() }, 0, version);
    await sleepUntil(() => storage.runs.get(run.id).status === 'waiting', 15);
    const { executionId } = storage.runs.binding(run.id);
    const stepId = storage.runs.activeStep(run.id).id;
    queue.resumeWait({ runId: run.id, nodeId: 'response', stepId, version, executionId }, outcome);
    await sleepUntil(() => storage.runs.get(run.id).finishedAt, 15);
    assert.equal(storage.runs.get(run.id).status, 'completed');
  }
  assert.deepEqual(branchesTaken, ['reply', 'timeout']);
  assert.equal(signatures.size, 3);
  parks = true;
  const parked = queue.enqueue(copy.name, { source: 'manual', key: randomUUID(), project: 'billing-api',
    title: 'Тест вызова на сервере', time: new Date().toISOString() }, 0, version).run.id;
  await sleepUntil(() => storage.runs.get(parked).status === 'waiting' && storage.runs.activeStep(parked).kind === 'agent', 15);
  parks = false;
  queue.resume(parked, () => storage.runs.resume(parked, { summary: 'Готово после решения' }));
  await sleepUntil(() => storage.runs.get(parked).status === 'waiting' && storage.runs.activeStep(parked).kind === 'wait', 15);
  assert.equal(agentSteps.length, 3);
  assert.equal(storage.runs.detail(parked).steps.find(item => item.kind === 'agent').summary, 'Готово после решения');
  assert.equal(signatures.size, 4);
  console.log('Verified custom nodes, separate replay threads, review loop, native wait/resume and cleanup');
} finally {
  await queue?.close();
  await bridge?.close();
  await engine?.close();
  await host?.close();
  storage?.close();
  try { for (const signature of signatures) await checkToken(home, signature); }
  finally { await rm(home, { recursive: true, force: true }); }
}
