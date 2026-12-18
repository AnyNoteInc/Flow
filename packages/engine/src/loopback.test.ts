import { createServer, setGlobalProxyFromEnv, type RequestListener } from 'node:http';
import { expect, it } from 'vitest';
import { N8nApi } from './api.js';
import { EngineTimeout, loopback } from './loopback.js';
import { executeDraft } from './lab.js';
import { summaryGraph } from '@flow/shared';
import { randomUUID } from 'node:crypto';

async function server(handle: RequestListener) {
  const instance = createServer(handle);
  await new Promise<void>(resolve => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected socket');
  return { port: address.port, close: () => { instance.close(); instance.closeAllConnections(); } };
}

it('does not give a global proxy any requests, engine headers or MCP calls', async () => {
  let calls = 0;
  const proxy = await server((_req, res) => { ++calls; res.writeHead(403).end(); });
  const service = await server((req, res) => {
    switch (req.url) {
      case '/healthz/readiness': res.setHeader('x-flow-proof', 'proof'); break;
      case '/rest/login': res.setHeader('set-cookie', 'session=sample; HttpOnly'); break;
      case '/rest/api-keys': return res.end(JSON.stringify({ data: { rawApiKey: 'a'.repeat(32) } }));
      case '/api/v1/workflows?limit=1': return res.end(JSON.stringify({ data: [] }));
      case '/rest/mcp/workflows/toggle-access': break;
      default: res.writeHead(404);
    }
    res.end();
  });
  const reset = setGlobalProxyFromEnv({ HTTP_PROXY: 'http://127.0.0.1:' + proxy.port, NO_PROXY: '' });
  try {
    const api = new N8nApi(service.port, 'gate', 'proof', new AbortController().signal);
    await api.connect({ get: async () => undefined, put: async () => {} },
      { password: 'sample', encryptionKey: 'sample', apiKey: undefined }, 'test');
    await api.allowTestWorkflow('sample');
    expect(calls).toBe(0);
  } finally { reset(); proxy.close(); service.close(); }
});

it('distinguishes transport and MCP deadlines from generic engine failures', async () => {
  const slow = await server(() => {});
  try {
    await expect(loopback('http://127.0.0.1:' + slow.port, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15), headers: {},
    })).rejects.toBeInstanceOf(EngineTimeout);
  } finally { slow.close(); }
  const api = {
    request: async () => ({ id: 'one', active: false }),
    allowTestWorkflow: async () => {},
    testTool: async () => ({ executionId: '22', status: 'error', error: 'Workflow execution timed out after 25 seconds' }),
  };
  await expect(executeDraft(api, summaryGraph('one', 'demo', 'local'), randomUUID(), () => {})).rejects.toBeInstanceOf(EngineTimeout);
});
