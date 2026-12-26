// A stand-in for the runtime of Computer Use, for probe-computer.mjs: one tool that asks and reports the answer. It touches nothing.
import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const waiting = new Map();
let next = 1000;
const text = value => ({ content: [{ type: 'text', text: value }] });
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === undefined) return;
  if (!method) { waiting.get(id)?.(result); waiting.delete(id); return; }
  if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cua_repl', version: '0' } } });
  if (method === 'tools/list') return send({ id, result: { tools: [
    { name: 'js', description: 'Asks', inputSchema: { type: 'object', properties: { code: { type: 'string' }, title: { type: 'string' } }, required: ['code'] } },
    { name: 'turn_ended', description: 'Ends', inputSchema: { type: 'object', properties: {} } }] } });
  if (method !== 'tools/call') return send({ id, result: {} });
  if (params.name !== 'js') return send({ id, result: text('ended') });
  const ask = next++;
  const answer = new Promise(resolve => waiting.set(ask, resolve));
  // The words of the runtime of ChatGPT 26.1218.
  send({ id: ask, method: 'elicitation/create', params: { message: 'Allow Computer Use to use "Calculator"?', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', connector_name: 'Computer Use', tool_name: 'get_app_state', tool_title: 'Get app state',
      tool_params: { app: 'com.apple.calculator' }, tool_params_display: [{ name: 'app', display_name: 'App', value: 'Calculator' }], riskLevel: 'low', persist: ['session', 'always'] } } });
  send({ id, result: text((await answer)?.action ?? 'none') });
});
