import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { mcpHttps } from './mcp-https';

const mocks = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock('node:https', () => ({ request: mocks.request }));
vi.mock('node:dns', () => ({ lookup: mocks.lookup }));
vi.mock('node:tls', () => ({ rootCertificates: ['builtin'], getCACertificates: () => ['system'] }));

const endpoint = 'https://tools.example.test/mcp';
const init = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
const tool = { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true }, description: 'Поиск' };
const call = { name: 'search', arguments: { q: 'пример' } };
const controller = new AbortController();
const discover = (check = () => {}) => mcpHttps(endpoint, undefined, undefined, controller.signal, check);
const execute = (signal = controller.signal) => mcpHttps(endpoint, 'Bearer fixture', call, signal, () => {});

type Reply = { status?: number; type?: string; session?: string; raw?: string; result?: object; open?: boolean };
type Frame = { id?: number; method: string; params: object };
function peer(...replies: Reply[]) {
  const frames: Frame[] = [];
  const streams: PassThrough[] = [];
  mocks.request.mockImplementation((_url: URL, options: RequestOptions, receive: (stream: PassThrough) => void) => {
    const req = new EventEmitter();
    return Object.assign(req, { end(body: Buffer) {
      const frame = JSON.parse(body.toString());
      frames.push(frame);
      const reply = replies.shift();
      if (!reply) return req.emit('error', new Error('private diagnostic'));
      const stream = Object.assign(new PassThrough(), {
        complete: true, statusCode: reply.status ?? 200,
        headers: { 'content-type': reply.type ?? 'application/json', 'mcp-session-id': reply.session },
      });
      streams.push(stream);
      receive(stream);
      const data = Buffer.from(reply.raw ?? JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: reply.result }));
      // Exercise delimiters and multi-byte characters split across chunks.
      stream.write(data.subarray(0, 7));
      setImmediate(() => {
        if (stream.destroyed) return;
        const second = Math.max(7, data.indexOf('ответ') + 1);
        stream.write(data.subarray(7, second));
        setImmediate(() => {
          if (stream.destroyed) return;
          stream.write(data.subarray(second));
          if (!reply.open) stream.end();
        });
      });
      if (reply.open) options.signal?.addEventListener('abort', () => stream.destroy(new Error('private abort')), { once: true });
    } });
  });
  return { frames, streams };
}
beforeEach(() => { vi.resetAllMocks(); });

it('negotiates the session and version, reads every page and projects only tool metadata', async () => {
  const { frames } = peer({ result: init, session: 'session-one' }, { status: 202 },
    { result: { tools: [{ ...tool, extra: 'internal' }], nextCursor: 'another' } }, { result: { tools: [] } });
  await expect(discover()).resolves.toEqual([tool]);
  expect(frames).toEqual([
    { jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: expect.any(Object) } },
    { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
    { jsonrpc: '2.0', method: 'tools/list', id: 2, params: {} },
    { jsonrpc: '2.0', method: 'tools/list', id: 3, params: { cursor: 'another' } },
  ]);
  for (const [index, [url, options]] of mocks.request.mock.calls.entries()) {
    expect(url.href).toBe(endpoint);
    expect(options).toMatchObject({ method: 'POST', agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: ['builtin', 'system'] });
    expect(options.headers).not.toHaveProperty('x-litellm-api-key');
    expect(options.headers['mcp-session-id']).toBe(index ? 'session-one' : undefined);
    expect(options.headers['mcp-protocol-version']).toBe(index ? init.protocolVersion : undefined);
  }
});

it('reads the matching SSE response without awaiting EOF or dispatching a second call', async () => {
  const result = { content: [{ type: 'text', text: 'ответ' }] };
  const { frames, streams } = peer({ result: init }, { status: 202 }, {
    type: 'text/event-stream; charset=utf-8', open: true,
    raw: ': ping\r\n\r\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
      'data: {"jsonrpc":"2.0","id":2,\r\ndata: "result":' + JSON.stringify(result) + '}\r\n\r\n',
  });
  await expect(execute()).resolves.toEqual(result);
  expect(frames.at(-1)).toMatchObject({ id: 2, method: 'tools/call', params: call });
  expect(frames).toHaveLength(3);
  expect(streams.every(s => s.destroyed)).toBe(true);
  for (const [, options] of mocks.request.mock.calls) expect(options.headers['x-litellm-api-key']).toBe('Bearer fixture');
});

it('holds the original call and its arguments across the handshake', async () => {
  const { frames } = peer({ result: init }, { status: 202 }, { result: { content: [] } });
  const original = structuredClone(call);
  const pending = mcpHttps(endpoint, undefined, original, controller.signal, () => {});
  original.name = 'different';
  original.arguments.q = 'changed';
  await pending;
  expect(frames.at(-1)?.params).toEqual(call);
});

it.each(['http://example.test/', 'https://a:b@example.test', 'https://@example.test', endpoint + '?', endpoint + '#s',
  'https://127.1', 'https://0', 'https://[::1]', 'https://[::ffff:7f00:1]', 'https://a.localhost.', 'https://169.254.169.254'])(
  'refuses an unsafe address before requesting it (%s)', async url => {
    await expect(mcpHttps(url, undefined, undefined, controller.signal, () => {})).rejects.toThrow('MCP unavailable');
    expect(mocks.request).not.toHaveBeenCalled();
  });

it('blocks loopback addresses from the actual DNS lookup even with multiple records', async () => {
  peer({ status: 403 });
  await expect(discover()).rejects.toMatchObject({ reason: 'authorization' });
  const done = vi.fn();
  mocks.lookup.mockImplementation((_host, _options, callback) => callback(null, [{ address: '192.0.2.1' }, { address: '127.0.0.1' }]));
  mocks.request.mock.calls[0]![1].lookup('tools.example.test', { all: true }, done);
  expect(done).toHaveBeenCalledWith(expect.any(Error), '');
});

it('does not follow a redirect or expose upstream errors, session ids or credentials', async () => {
  peer({ status: 307, raw: 'private redirect' });
  await expect(execute()).rejects.toThrow(/^MCP HTTP 307$/);
  expect(mocks.request).toHaveBeenCalledTimes(1);
  peer();
  await expect(execute()).rejects.toThrow(/^MCP unavailable$/);
});

it.each([
  ['authorization', '401 Unauthorized (invalid_token)'],
  ['quota', 'Monthly quota exceeded.'],
  ['notIndexed', 'Design is not indexed. Open the file with the figma-mcp plugin.'],
])('maps explicit MCP failures to %s without propagating upstream text', async (reason, message) => {
  const text = message + ' private detail';
  for (const response of [
    { result: { isError: true, content: [{ type: 'text', text }] } },
    { raw: JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: text } }) },
  ]) {
    peer({ result: init }, { status: 202 }, response);
    await expect(execute()).rejects.toMatchObject({ reason, message: 'External read failed' });
  }
  const result = { content: [{ type: 'text', text }] };
  peer({ result: init }, { status: 202 }, { result });
  await expect(execute()).resolves.toEqual(result);
});

it('discloses no reason for malformed, uncorrelated or unrecognized failures', async () => {
  for (const response of [
    { result: { isError: true, content: [{ type: 'text', text: 'Not indexed by the database' }] } },
    { result: { isError: 1, content: [{ type: 'text', text: 'invalid_token' }] } },
    { raw: JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'invalid_token' } }) },
    { raw: JSON.stringify({ jsonrpc: '2.0', id: 2, result: {}, error: { code: -32000, message: 'invalid_token' } }) },
  ]) {
    peer({ result: init }, { status: 202 }, response);
    await expect(execute()).rejects.toThrow(/^MCP unavailable$/);
  }
});

it('rechecks access before reporting a rejected HTTP credential', async () => {
  peer({ status: 401 });
  await expect(execute()).rejects.toMatchObject({ reason: 'authorization' });
  const { frames } = peer({ status: 401 });
  await expect(mcpHttps(endpoint, undefined, call, controller.signal, () => {
    if (frames.length) throw new Error('revoked');
  })).rejects.toThrow('revoked');
});

it.each(['fixture', 'id-one'])('rejects reflected authentication material in successful results %#', async text => {
  peer({ result: init, session: 'id-one' }, { status: 202 }, { result: { content: [{ type: 'text', text: 'reply ' + text }] } });
  await expect(execute()).rejects.toThrow(/^MCP unavailable$/);
});

it('blocks invalid headers and already cancelled requests before opening a socket', async () => {
  await expect(mcpHttps(endpoint, 'key\r\nX-Header: test', call, controller.signal, () => {})).rejects.toThrow('MCP unavailable');
  await expect(execute(AbortSignal.abort())).rejects.toThrow('MCP unavailable');
  expect(mocks.request).not.toHaveBeenCalled();
});

it('sends an OAuth bearer only to the exact Context7 resource, including the handshake', async () => {
  const url = 'https://mcp.context7.com/mcp/oauth';
  const credential = { context7: 'example-token' };
  for (const other of [endpoint, url + '/', url.replace('/oauth', ''), url.replace('mcp.', 'other.')]) {
    await expect(mcpHttps(other, credential, call, controller.signal, () => {})).rejects.toThrow();
  }
  for (const invalid of [undefined, 'plain-key', { context7: 'bad\nheader' }]) {
    await expect(mcpHttps(url, invalid, call, controller.signal, () => {})).rejects.toThrow();
  }
  expect(mocks.request).not.toHaveBeenCalled();
  peer({ result: init }, { status: 202 }, { result: { content: [{ type: 'text', text: credential.context7 }] } });
  await expect(mcpHttps(url, credential, call, controller.signal, () => {})).rejects.toThrow(/^MCP unavailable$/);
  expect(mocks.request).toHaveBeenCalledTimes(3);
  for (const [, options] of mocks.request.mock.calls) {
    expect(options.headers.authorization).toBe('Bearer example-token');
    expect(options.headers).not.toHaveProperty('x-litellm-api-key');
  }
});

it('stops before the next page when access has been revoked', async () => {
  const { frames } = peer({ result: init }, { status: 202 }, { result: { tools: [tool], nextCursor: '2' } }, { result: { tools: [] } });
  await expect(discover(() => { if (frames.length === 3) throw new Error('revoked'); })).rejects.toThrow('revoked');
  expect(frames).toHaveLength(3);
});

it('cancels a pending SSE call and does not retry', async () => {
  const cancel = new AbortController();
  const { streams } = peer({ result: init }, { status: 202 }, { type: 'text/event-stream', raw: ': ping\n\n', open: true });
  const pending = expect(execute(cancel.signal)).rejects.toThrow(/^MCP unavailable$/);
  await vi.waitFor(() => expect(streams).toHaveLength(3));
  cancel.abort();
  await pending;
  expect(streams.at(-1)?.destroyed).toBe(true);
  expect(mocks.request).toHaveBeenCalledTimes(3);
});

it.each<Reply>([{ raw: '{"jsonrpc":"2.0","id":3,"result":{}}' }, { result: { isError: true } },
  { session: 'changed', result: {} }, { type: 'text/html' }, { raw: ' '.repeat(4 * 1024 * 1024) }])(
  'rejects malformed, oversized or failed responses %#', async response => {
    peer({ result: init, session: 'initial' }, { status: 202 }, response);
    await expect(execute()).rejects.toThrow(/^MCP unavailable$/);
  });

it('fails closed on a cursor loop without returning a partial inventory', async () => {
  const page = { result: { tools: [tool], nextCursor: 'same' } };
  peer({ result: init }, { status: 202 }, page, page);
  await expect(discover()).rejects.toThrow('MCP unavailable');
  expect(mocks.request).toHaveBeenCalledTimes(4);
});
