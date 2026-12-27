import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { gatewayDelivery, type ExternalReadFailure } from '@flow/shared';
import { gatewayRequests } from '../src/requests.js';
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

it('preserves reviewed read failures over IPC and reports them as MCP tool errors', async () => {
  let reason: ExternalReadFailure | undefined;
  const requests = gatewayRequests((correlation, { ticket }) => {
    const answer = { type: 'refused', ticket, reason };
    requests.receive({ correlation, answer: { ...answer, reason: 'private-data' } });
    requests.receive({ correlation, answer: { ...answer, message: 'private-data' } });
    requests.receive(gatewayDelivery.parse({ correlation, answer }));
  });
  const server = await startGateway(vi.fn(), requests.forward);
  const call = async (name: string) => {
    const response = await fetch('http://127.0.0.1:' + server.endpoint.port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + server.endpoint.token, 'x-flow-lease': 'a'.repeat(64),
        'x-flow-thread': randomUUID(), 'x-flow-session': randomUUID(),
        accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }),
    });
    return response.json();
  };
  try {
    const name = 'ext_docs__search';
    expect(await call(name)).toMatchObject({ error: { code: -32601 } });
    for (const [category, pattern] of [
      ['authorization', /не принял ключ/], ['credentialStore', /хранилища ОС/], ['offline', /не отвечает/],
      ['timeout', /вовремя/], ['tooLarge', /слишком большой/], ['withheld', /ключи или пароли/],
    ] as const) {
      reason = category;
      expect(await call(name)).toEqual({ jsonrpc: '2.0', id: 1, result: {
        isError: true, content: [{ type: 'text', text: expect.stringMatching(pattern) }],
      } });
    }
    reason = undefined;
    expect(await call(name)).toMatchObject({ error: { code: -32601 } });
    reason = 'offline';
    expect(await call('workflow_get')).toMatchObject({ error: { code: -32601 } });
  } finally { requests.close(); await server.close(); }
});
