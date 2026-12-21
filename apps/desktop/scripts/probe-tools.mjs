// S6-17.3e4: a gateway tool called by the pinned Codex itself. The model is a stub on this computer that asks
// for one tool and then answers: no login, no OpenAI, no network, a temporary profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConfigService, prepareCodex } from '@flow/config';
import { openThread, RpcClient, stdioTransport } from '../../../packages/codex-client/dist/index.js';
import { startGateway } from '../../mcp-gateway/dist/server.js';

const root = resolve(import.meta.dirname, '../../..');
const binary = join(root, 'apps/desktop/vendor/codex/bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-tools-'));
const lease = { grantToken: 'a'.repeat(64), threadId: randomUUID(), session: randomUUID() };
const offered = [];
const model = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    offered.push(...body.tools.map(tool => tool.name ?? tool.type));
    const id = 'resp_' + randomUUID();
    const item = JSON.stringify(body.input).includes('function_call_output') ?
      { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Готово' }] } :
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', namespace: 'mcp__flow', name: 'workflow_get', arguments: '{"id":"demo"}' };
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
  gateway = await startGateway(() => {}, async frame => {
    frames.push(frame);
    return frame.call ? { type: 'output', ticket: frame.ticket, data: { ok: true } } : { type: 'list', ticket: frame.ticket,
      tools: [{ name: 'workflow_get', description: 'Прочитать процесс', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }] };
  });
  config = createConfigService(home, () => {});
  const paths = prepareCodex(home, { sources: config, memory: { memoryEnabled: false }, gatewayPort: gateway.endpoint.port });
  const file = join(paths.home, 'config.toml');
  const toml = await readFile(file, 'utf8');
  assert.ok(!toml.includes(lease.grantToken));
  await writeFile(file, toml.replace('cli_auth_credentials_store = "keyring"', 'cli_auth_credentials_store = "ephemeral"\nmodel_provider = "stub"\nmodel = "stub"') +
    '\n[model_providers.stub]\nname = "stub"\nbase_url = "http://127.0.0.1:' + model.address().port + '/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nrequest_max_retries = 0\nstream_max_retries = 0\n');
  for (const allowed of [true, false]) {
    frames.length = offered.length = 0;
    const events = [];
    const base = stdioTransport({ ...paths, binary, disablePlugins: true, gatewayToken: gateway.endpoint.token, ...(allowed && { lease }) });
    const rpc = new RpcClient({ ...base, start: (receive, closed) => base.start(message => { events.push(message); receive(message); }, closed) }, () => {}, () => {});
    try {
      await rpc.initialize();
      const { threadId } = await openThread(rpc, paths.cwd, 'chat', undefined, { developerInstructions: 'Проверка' });
      await rpc.call('turn/start', { threadId, input: [{ type: 'text', text: 'Проверка', text_elements: [] }] });
      for (let i = 0; i < 80 && !events.some(event => event.method === 'turn/completed'); i++) await new Promise(done => setTimeout(done, 250));
      assert.ok(events.some(event => event.method === 'turn/completed'));
    } finally { await rpc.close(); }
    const calls = frames.filter(frame => frame.call);
    if (allowed) {
      // The lease reaches the gateway in headers, and approval_policy "never" does not refuse the call.
      assert.deepEqual(calls.map(({ grantToken, threadId, session, call }) => ({ grantToken, threadId, session, call })),
        [{ ...lease, call: { name: 'workflow_get', arguments: { id: 'demo' } } }]);
      assert.ok(offered.includes('mcp__flow'));
    } else {
      assert.equal(frames.length, 0);
      assert.ok(!offered.includes('mcp__flow'));
    }
    // Nothing that reads files, starts other agents or picks models past the gateway.
    for (const name of ['view_image', 'multi_agent_v1', 'goals', 'list_agent_models', 'shell', 'web_search']) assert.ok(!offered.includes(name), name);
    console.log('Codex tools · ' + (allowed ? 'lease' : 'no lease') + ' OK · ' + [...new Set(offered)].join(', '));
  }
} finally {
  await Promise.allSettled([gateway?.close(), config?.close()]);
  model.closeAllConnections();
  model.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
