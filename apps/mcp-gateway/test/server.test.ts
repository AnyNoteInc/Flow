import { expect, it, vi } from 'vitest';
import { startGateway } from '../src/server.js';

it('limits the gateway to authenticated local clients, lists no tools and rejects direct calls', async () => {
  const denied = vi.fn();
  const server = await startGateway(denied);
  const url = 'http://127.0.0.1:' + server.endpoint.port + '/mcp';
  const headers = { Authorization: 'Bearer ' + server.endpoint.token,
    Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  const request = (method: string, params = {}, extra = {}) => fetch(url, {
    method: 'POST', headers: { ...headers, ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  try {
    expect((await fetch(url)).status).toBe(401);
    expect((await request('ping', {}, { Authorization: 'Bearer invalid' })).status).toBe(401);
    expect((await request('ping', {}, { Origin: 'http://localhost' })).status).toBe(403);
    expect((await fetch(url, { headers })).status).toBe(405);
    expect((await request('ping', { x: 'x'.repeat(65536) })).status).toBe(413);
    const hello = await request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    expect(await hello.json()).toMatchObject({ result: { serverInfo: { name: 'flow' } } });
    expect(await (await request('tools/list')).json()).toMatchObject({ result: { tools: [] } });
    expect(await (await request('tools/call', { name: 'untrusted' })).json()).toMatchObject({ error: { code: -32601 } });
    expect(denied).toHaveBeenCalledTimes(2);
  } finally {
    await server.close();
  }
  await expect(fetch(url)).rejects.toThrow();
});
