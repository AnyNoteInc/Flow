// Disposable compatibility probe. Never uses a running instance or a real profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { N8nApi, identity, n8nEnvironment, nodeExecutable, ownerEmail, secret } from '../dist/index.js';

const { n8n: version, node: nodeMajor } = JSON.parse(await readFile('../../versions.json', 'utf8'));
const runtime = { version, nodeMajor, node: resolve('.turbo/runtime', nodeExecutable),
  cli: resolve('.turbo/runtime/node_modules/n8n/bin/n8n') };
assert.equal(JSON.parse(await readFile(resolve(runtime.cli, '../../package.json'), 'utf8')).version, version);
const launcher = await readFile('runtime/launcher.cjs', 'utf8');
const home = await mkdtemp(join(tmpdir(), 'flow-capabilities-'));
const secrets = new Set();
const instances = [];
// This standalone experiment must never inherit an outbound proxy, including
// when Node has --use-env-proxy enabled. Observe every login without logging it.
process.env.no_proxy = process.env.NO_PROXY = '*';
const origins = new Set();
const localFetch = globalThis.fetch;
let sessions = 0;
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (!origins.has(target.origin) || init?.redirect !== 'error') throw new Error('Non-local request');
  const result = await localFetch(url, init);
  for (const cookie of result.headers.getSetCookie()) {
    const value = cookie.split(';')[0].split('=').slice(1).join('=');
    if (value.length > 16) {
      secrets.add(value);
      if (target.pathname === '/rest/login') sessions++;
    }
  }
  return result;
};
let phase = 'startup';

async function checkStorage(folder) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await checkStorage(path);
    if (entry.isFile()) {
      const contents = await readFile(path);
      for (const value of secrets) assert.ok(!contents.includes(value), 'Credential persisted in test profile');
    }
  }
}
function freePort() {
  const server = createServer();
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}
async function start(editor) {
  const profile = join(home, editor ? 'editor' : 'test');
  await mkdir(join(profile, '.n8n'), { mode: 0o700, recursive: true });
  await mkdir(join(profile, 'tmp'), { mode: 0o700 });
  const vault = { get: async () => undefined, put: async (_name, value) => { secrets.add(value); } };
  const owner = await identity(vault);
  const gate = secret();
  const proof = secret();
  secrets.add(gate);
  secrets.add(proof);
  const [port, broker] = await Promise.all([freePort(), freePort()]);
  const base = 'http://127.0.0.1:' + port;
  origins.add(base);
  const env = { ...n8nEnvironment(profile, runtime, 1, port, broker),
    N8N_DISABLE_UI: String(!editor), N8N_MCP_MANAGED_BY_ENV: 'true', N8N_MCP_ACCESS_ENABLED: String(!editor),
    N8N_MCP_PREFERENCES_ENABLED: 'false', N8N_MCP_BUILDER_ENABLED: String(!editor) };
  const child = spawn(runtime.node, ['-e', launcher], {
    env, cwd: resolve('.turbo/runtime'), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const controller = new AbortController();
  const exited = new Promise(done => {
    const finish = () => { controller.abort(); done(); };
    child.once('exit', finish);
    child.once('error', () => { if (!child.pid) finish(); });
  });
  instances.push(async () => {
    if (controller.signal.aborted) return;
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(timeout); }
  });
  child.send({ ...owner, cli: runtime.cli, gate, proof, version, nodeMajor, maxSlots: 1 });
  const api = new N8nApi(port, gate, proof, controller.signal, globalThis.fetch);
  for (let i = 0; i < 350 && !await api.healthy(); i++) await wait(200, undefined, { signal: controller.signal });
  await api.connect(vault, owner);
  const request = (path, method, data, headers = {}) => fetch(base + path, { method, redirect: 'error',
    headers: { 'x-flow-engine': gate, 'content-type': 'application/json', ...headers },
    body: data && JSON.stringify(data), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]) });
  const headers = { origin: base, 'browser-id': secret() };
  const login = await request('/rest/login', 'POST', { emailOrLdapLoginId: ownerEmail, password: owner.password }, headers);
  assert.ok(login.ok);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  await login.body?.cancel();
  assert.ok(cookie);
  const rest = async (path, method = 'GET', data) => {
    const reply = await request('/rest/' + path, method, data, { ...headers, cookie });
    assert.equal(reply.status, 200);
    return (await reply.json()).data;
  };
  const closed = await fetch(base + '/', { redirect: 'error', signal: AbortSignal.timeout(3000) });
  assert.equal(closed.status, 403);
  await closed.body?.cancel();
  return { api, request, rest };
}

function graph(name) {
  return { name, settings: { executionOrder: 'v1' }, nodes: [
    { id: randomUUID(), name: 'Receive', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0],
      webhookId: randomUUID(), parameters: { httpMethod: 'POST', path: randomUUID(), responseMode: 'onReceived' } },
    { id: randomUUID(), name: 'Result', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [240, 0], parameters: {} },
  ], connections: { Receive: { main: [[{ node: 'Result', type: 'main', index: 0 }]] } } };
}
async function probe() {
  const lab = await start(false);
  const { api, request, rest } = lab;
  phase = 'credentials';
  const unauthorized = await request('/mcp-server/http', 'POST', {});
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  const { apiKey } = await rest('mcp/api-key');
  assert.ok(apiKey?.startsWith('eyJ'));
  secrets.add(apiKey);
  let next = 0;
  async function rpc(method, params) {
    phase = params.name ?? method;
    const id = ++next;
    const response = await request('/mcp-server/http', 'POST', { jsonrpc: '2.0', id, method, params }, {
      accept: 'application/json, text/event-stream', authorization: 'Bearer ' + apiKey, 'mcp-protocol-version': '2025-06-18',
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    const message = body.startsWith('{') ? JSON.parse(body) :
      body.split(/\r?\n/).filter(l => l.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(r => r.id === id);
    assert.equal(message?.id, id);
    assert.ok(!message.error);
    return message.result;
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flow-probe', version: '1' } });
  assert.ok(init.capabilities?.tools);
  const { tools } = await rpc('tools/list', {});
  for (const name of ['test_workflow', 'get_workflow_versions_diff', 'search_nodes', 'get_node_types',
    'validate_node_config', 'validate_workflow']) assert.ok(tools.some(tool => tool.name === name));
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const found = await call('search_nodes', { queries: ['webhook'] });
  const described = await call('get_node_types', { nodeIds: [{ nodeId: 'n8n-nodes-base.webhook' }] });
  const valid = await call('validate_node_config', { nodes: [{ type: 'n8n-nodes-base.noOp', typeVersion: 1, parameters: {} }] });
  const invalid = await call('validate_node_config', { nodes: [{ type: 'flow.invalid', typeVersion: 1, parameters: {} }] });
  assert.ok(found.structuredContent?.results.includes('n8n-nodes-base.webhook'));
  assert.ok(described.structuredContent?.definitions.includes('n8n-nodes-base.webhook'));
  assert.equal(valid.structuredContent?.valid, true);
  // This is evidence for the application allowlist, not a reason to accept the node.
  console.log('Catalogue and known node OK. Unknown type accepted by n8n:', invalid.structuredContent?.valid === true);
  // This tool accepts SDK source, not an n8n JSON graph. Never forward a user string.
  assert.ok(tools.find(tool => tool.name === 'validate_workflow').inputSchema.properties.code);
  const bad = await call('validate_workflow', { code: 'export default null;' });
  assert.ok(bad.structuredContent?.valid === false || bad.isError);
  phase = 'create';
  const draft = graph('Flow test');
  const created = await api.request('POST', 'workflows', draft);
  const workflowId = created.id;
  const resource = 'workflows/' + workflowId;
  assert.ok(workflowId && created.versionId && created.active === false);
  const test = () => call('test_workflow', { workflowId, pinData: { Receive: [{ json: { fixture: 'sample' } }] }, timeout: 10 });
  const before = await test();
  assert.equal(before.structuredContent?.status, 'error');
  assert.ok(!before.structuredContent.executionId);
  phase = 'expose one workflow';
  await rest('mcp/workflows/toggle-access', 'PATCH', { workflowIds: [workflowId], availableInMCP: true });
  const result = await test();
  assert.equal(result.structuredContent?.status, 'success');
  assert.ok(result.structuredContent.executionId);
  console.log('MCP grant to one inactive workflow and pinned input OK');
  phase = 'history';
  const first = await api.request('GET', resource);
  draft.nodes[1].position[0] += 120;
  const change = await api.request('PUT', resource, draft);
  const diff = await call('get_workflow_versions_diff', { workflowId, fromVersionId: first.versionId, toVersionId: change.versionId });
  assert.ok(diff.structuredContent?.success);
  assert.equal(diff.structuredContent.nodesModified.length, 0);
  draft.nodes[0].parameters.path = randomUUID();
  const updated = await api.request('PUT', resource, draft);
  const changed = await call('get_workflow_versions_diff', { workflowId, fromVersionId: change.versionId, toVersionId: updated.versionId });
  assert.equal(changed.structuredContent?.nodesModified?.length, 1);
  assert.equal(changed.structuredContent.nodesModified[0].name, 'Receive');
  console.log('Version diff detects parameters and omits layout-only changes');
  assert.notEqual(first.versionId, change.versionId);
  phase = 'editor';
  const edit = await start(true);
  const root = await edit.request('/', 'GET');
  const html = await root.text();
  assert.equal(root.status, 200);
  assert.ok(html.includes('<html') && html.includes('<script'));
  const restricted = await edit.request('/mcp-server/http', 'POST', {});
  assert.equal(restricted.status, 404);
  await restricted.body?.cancel();
  const clone = await edit.api.request('POST', 'workflows', draft);
  assert.equal(clone.active, false);
  assert.notEqual(clone.id, created.id);
  assert.equal((await edit.api.request('GET', 'workflows')).data.length, 1);
  draft.nodes[1].position[0] = 450;
  await edit.api.request('PUT', 'workflows/' + clone.id, draft);
  const original = await api.request('GET', resource);
  assert.equal(original.active, false);
  assert.equal(original.nodes[1].position[0], 360);
  assert.equal((await edit.api.request('GET', 'workflows/' + clone.id)).nodes[1].position[0], 450);
  const page = await edit.request('/workflow/' + clone.id, 'GET');
  assert.equal(page.status, 200);
  await page.body?.cancel();
  console.log('Separate editor profile and independent draft round trip OK');
}
try {
  console.log('n8n', version);
  await probe();
  assert.ok(sessions >= 4);
  await checkStorage(home);
  console.log('No plaintext test credentials in either profile');
} catch (error) {
  // Avoid assertion payloads, tokens and raw responses in CI output.
  console.error('n8n capability check failed:', phase, error.status ?? error.code ?? 'unknown');
  process.exitCode = 1;
} finally {
  try { await Promise.all(instances.map(close => close())); await checkStorage(home); }
  finally { globalThis.fetch = localFetch; await rm(home, { force: true, recursive: true, maxRetries: 3 }); }
}
