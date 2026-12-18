import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startSidecar } from '../src/sidecar.ts';

// Exercise the real pinned queue, including the release path after a shrink.
{
  const load = createRequire(CLI_PATH);
  const library = { parent: true };
  runInNewContext(LAUNCHER, { require: load, module: library });
  const { ConcurrencyQueue } = load('../dist/concurrency/concurrency-queue.js');
  const queue = new ConcurrencyQueue(4);
  for (const id of ['a', 'b', 'c', 'd']) await queue.enqueue(id);
  library.exports.resizeQueue(queue, -2);
  const fifth = queue.enqueue('e');
  queue.dequeue();
  queue.dequeue();
  assert.equal(queue.has('e'), true);
  queue.dequeue();
  assert.equal(queue.has('e'), false);
  await fifth;
  console.log('n8n queue 4 -> 2 passed');
}

const home = await mkdtemp(join(tmpdir(), 'flow-sidecar-'));
const profile = join(home, 'state/n8n');
const values = new Map();
const vault = {
  async get(key) { return values.get(key); },
  async put(key, value) {
    assert.ok(!values.has(key), 'keys must be reused across restarts');
    values.set(key, value);
  },
};
const runtime = {
  version: N8N_VERSION, launcher: LAUNCHER, node: process.execPath,
  cli: CLI_PATH, nodeMajor: NODE_MAJOR.split(".")[0], extensions: EXTENSION_PATH,
};
const phases = [];
const sidecar = startSidecar({
  vault, profile, slots: 1, runtime, healthInterval: 500,
  onStatus({ state, reason }) {
    phases.push(state);
    console.log('n8n', N8N_VERSION, state, reason ?? '');
  },
});

async function ready() {
  for (let i = 0; i < 460; i++) {
    if (sidecar.api()) return sidecar.api();
    if (['failed', 'unavailable'].includes(sidecar.status().state)) break;
    await wait(200);
  }
  throw new Error('n8n was not ready');
}
async function checkDirectory(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) await checkDirectory(file);
    if (!entry.isFile()) continue;
    const contents = await readFile(file);
    for (const [name, value] of values) {
      assert.equal(contents.includes(value), false, 'credential ' + name + ' found in ' + entry.name);
    }
  }
}

try {
  const first = await ready();
  assert.equal(values.size, 3);
  await sidecar.resize(2);
  assert.equal(sidecar.status().slots, 2);
  assert.equal(sidecar.api(), first);
  const path = 'flow-' + randomUUID();
  const result = await first.request('POST', 'workflows', {
    name: 'Flow probe',
    nodes: [
      { name: 'Receive', type: 'n8n-nodes-base.webhook', typeVersion: 2, id: randomUUID(),
        position: [0, 0], webhookId: randomUUID(), parameters: { httpMethod: 'POST', path, responseMode: 'onReceived' } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', typeVersion: 1, id: randomUUID(), position: [200, 0], parameters: {} },
    ],
    connections: { Receive: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } }, settings: { executionOrder: 'v1' },
  });
  assert.ok(result.id);
  console.log('Workflow created');
  const resource = 'workflows/' + result.id;
  await first.request('POST', resource + '/activate', {});
  console.log('Workflow activated');
  const port = first.port;
  const probe = await fetch('http://127.0.0.1:' + port + '/webhook/' + path, { method: 'POST' });
  assert.equal(probe.status, 403, 'webhook must refuse unauthenticated callers');
  await first.webhook('webhook/' + path, { sample: 'local' });
  let executed = false;
  for (let i = 0; i < 30 && !executed; i++) {
    const reply = await first.request('GET', 'executions?workflowId=' + result.id + '&limit=1');
    executed = reply.data[0]?.status === 'success';
    if (!executed) await wait(300);
  }
  assert.equal(executed, true);
  await checkDirectory(home);
  const original = sidecar.pid();
  process.kill(original, 'SIGKILL');
  for (let i = 0; i < 50 && sidecar.api() === first; i++) await wait(100);
  const second = await ready();
  assert.ok(phases.includes('recovering') && original !== sidecar.pid());
  await assert.rejects(first.request('GET', resource));
  assert.equal((await second.request('GET', resource)).id, result.id);
  assert.equal(sidecar.status().slots, 2);
  await sidecar.resize(1);
  assert.equal(sidecar.status().slots, 1);
  await second.request('POST', resource + '/deactivate', {});
} finally {
  const pid = sidecar.pid();
  const boundPort = sidecar.api()?.port;
  await sidecar.close();
  try {
    assert.equal(sidecar.pid(), undefined);
    if (pid) assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    if (boundPort) await assert.rejects(fetch('http://127.0.0.1:' + boundPort + '/healthz/readiness', {
      signal: AbortSignal.timeout(1200),
    }));
    await checkDirectory(home);
  } finally { await rm(home, { recursive: true, force: true }); }
}
console.log('Owner, API, local gate, workflow, crash recovery, shutdown and secret checks passed');
