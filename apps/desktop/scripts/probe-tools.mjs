// S6-17.3e4: a gateway tool called by the pinned Codex itself. The model is a stub on this computer that asks
// for one tool and then answers: no login, no OpenAI, no network, a temporary profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConfigService, prepareCodex, prepareCodexRuns } from '@flow/config';
import { toolAuthority } from '@flow/mcp';
import { openThread, RpcClient, stdioTransport } from '../../../packages/codex-client/dist/index.js';
import { startGateway } from '../../mcp-gateway/dist/server.js';

const root = resolve(import.meta.dirname, '../../..');
const binary = join(root, 'apps/desktop/vendor/codex/bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const version = JSON.parse(await readFile(join(root, 'versions.json'), 'utf8')).codex;
const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-tools-'));
const internal = { name: 'workflow_get', arguments: { id: 'demo' } };
const external = { name: 'ext_demo__list_tools', arguments: {} };
// Exercise a catalog large enough to catch truncation or deferred lookup of MCP names.
const aliases = [external.name, ...Array.from({ length: 89 }, (_, i) => 'ext_demo__read_' + i)];
const offered = [], catalogs = [], outputs = [];
let call;
const model = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    offered.push(...body.tools.map(tool => tool.name ?? tool.type));
    const flow = body.tools.find(tool => tool.name === 'mcp__flow');
    catalogs.push(flow?.tools.map(tool => tool.name).sort() ?? []);
    const answer = body.input.find(item => item.type === 'function_call_output');
    if (answer) outputs.push(answer.output);
    const id = 'resp_' + randomUUID();
    const item = answer ?
      { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Готово' }] } :
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', namespace: 'mcp__flow', name: call.name, arguments: JSON.stringify(call.arguments) };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
let gateway;
let config;
try {
  const frames = [];
  const authority = toolAuthority({
    current: () => true, sensitive: () => false, audit() {}, policy: () => 'allow', isolated: () => true,
    operations: () => ({ workflow_get: {
      description: { name: internal.name, description: 'Прочитать процесс', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
      parse: args => args, run: () => ({ ok: true }),
    } }),
    external: subject => subject.area === 'mcp' || subject.runId ? aliases.map(name => ({
      description: { name, description: 'Список инструментов', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      parse: args => args, policy: () => 'allow', run: () => ({ ok: true, role: subject.role }),
    })) : [],
  });
  gateway = await startGateway(() => {}, async frame => {
    frames.push(frame);
    return authority.respond(frame);
  });
  config = createConfigService(home, () => {});
  const options = { sources: config, memory: { memoryEnabled: false }, gatewayPort: gateway.endpoint.port };
  const chat = prepareCodex(home, options);
  const workflow = { ...chat, ...prepareCodexRuns(home, options) };
  assert.notEqual(chat.home, workflow.home);
  const grants = new Set();
  for (const paths of [chat, workflow]) {
    const file = join(paths.home, 'config.toml');
    const toml = await readFile(file, 'utf8');
    assert.ok(!toml.includes(gateway.endpoint.token));
    assert.match(toml, /cli_auth_credentials_store = "keyring"/);
    await writeFile(file, toml.replace('cli_auth_credentials_store = "keyring"', 'cli_auth_credentials_store = "ephemeral"\nmodel_provider = "stub"\nmodel = "stub"') +
      '\n[model_providers.stub]\nname = "stub"\nbase_url = "http://127.0.0.1:' + model.address().port + '/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nrequest_max_retries = 0\nstream_max_retries = 0\n');
  }
  for (const [paths, action, scope, tools] of [
    [chat, internal, { role: 'chat' }, [internal.name]],
    [chat, external, { role: 'chat', area: 'mcp' }, aliases],
    [workflow, external, { role: 'analyst', runId: randomUUID(), workflowId: 'demo' }, [...aliases, internal.name]],
  ]) for (const allowed of [true, false]) {
    call = action;
    const kind = paths === chat ? 'chat' : 'workflow';
    const access = allowed && authority.issue(gateway.endpoint, {
      ...scope, threadId: randomUUID(), session: randomUUID(), account: 'a'.repeat(64),
    });
    const lease = access && access.lease;
    if (lease) {
      assert.ok(!grants.has(lease.grantToken));
      grants.add(lease.grantToken);
      assert.ok(!(await readFile(join(paths.home, 'config.toml'), 'utf8')).includes(lease.grantToken));
    }
    frames.length = offered.length = catalogs.length = outputs.length = 0;
    const events = [];
    const base = stdioTransport({ ...paths, binary, disablePlugins: true, gatewayToken: gateway.endpoint.token, ...(allowed && { lease }) });
    const rpc = new RpcClient({ ...base, start: (receive, closed) => base.start(message => { events.push(message); receive(message); }, closed) }, () => {}, () => {});
    try {
      const hello = await rpc.initialize();
      assert.ok(hello.userAgent.startsWith('flow/' + version + ' '));
      assert.equal(await realpath(hello.codexHome), paths.home);
      const { threadId } = await openThread(rpc, paths.cwd, kind, undefined, { developerInstructions: 'Проверка' });
      const status = await rpc.call('mcpServerStatus/list', { threadId, serverName: 'flow' });
      const flow = status.data.find(server => server.name === 'flow');
      assert.equal(flow?.runtimeStatus, 'connected');
      assert.deepEqual(Object.keys(flow.tools).sort(), allowed ? [...tools].sort() : []);
      await rpc.call('turn/start', { threadId, input: [{ type: 'text', text: 'Проверка', text_elements: [] }] });
      for (let i = 0; i < 80 && !events.some(event => event.method === 'turn/completed'); i++) await new Promise(done => setTimeout(done, 250));
      assert.ok(events.some(event => event.method === 'turn/completed'));
    } finally { if (access) access.release(); await rpc.close(); }
    assert.equal(catalogs.length, 2);
    for (const names of catalogs) assert.deepEqual(names, allowed ? [...tools].sort() : []);
    const calls = frames.filter(frame => frame.call);
    if (allowed) {
      // The lease reaches the gateway in headers, and approval_policy "never" does not refuse the call.
      assert.deepEqual(calls.map(frame => frame.call), [action]);
      assert.ok(frames.every(frame => frame.grantToken === lease.grantToken && frame.threadId === lease.threadId && frame.session === lease.session));
      assert.ok(outputs[0]?.includes(JSON.stringify({ ok: true, ...(action === external && { role: scope.role }) })));
      assert.ok(offered.includes('mcp__flow'));
    } else {
      assert.equal(frames.length, 0);
      assert.ok(!offered.includes('mcp__flow'));
      assert.ok(!outputs[0]?.includes('"ok":true'));
    }
    // Nothing that reads files, starts other agents or picks models past the gateway.
    for (const name of ['view_image', 'multi_agent_v1', 'goals', 'list_agent_models', 'shell', 'web_search']) assert.ok(!offered.includes(name), name);
    console.log('Codex tools · ' + kind + ' · ' + (allowed ? 'lease' : 'no lease') + ' OK · ' +
      catalogs[0].length + ' offered via flow · ' + action.name);
  }
} finally {
  await Promise.allSettled([gateway?.close(), config?.close()]);
  model.closeAllConnections();
  model.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
