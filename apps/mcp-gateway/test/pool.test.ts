import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { PeerTarget, UpstreamRequest } from '@flow/shared';
import { upstreamPool, type PoolEvents } from '../src/pool.js';
import { ProgramTransport } from '../src/program.js';
import { body, listen, streamable, toolServer } from './support/http.js';

const program = fileURLToPath(new URL('support/program.mjs', import.meta.url));
const id = () => randomBytes(32).toString('hex');
function setup(events: PoolEvents = {}) {
  const pool = upstreamPool({ loopback: true, events });
  onTestFinished(() => pool.close());
  const send = (request: UpstreamRequest, { confirm = () => Promise.resolve(true), signal = new AbortController().signal, browser = vi.fn() } = {}) =>
    pool.request(request, { confirm, signal, browser });
  const open = (connection: string, target: PeerTarget, timeout = 10_000) => send({ kind: 'open', connection, target, timeout });
  const call = (connection: string, name: string, args = {}, timeout = 10_000) => send({ kind: 'call', connection, name, arguments: args, timeout });
  return { pool, send, open, call };
}
function folder() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'flow-pool-')));
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }); });
  return path;
}
const local = (...args: string[]): PeerTarget => ({ transport: 'stdio', command: process.execPath, args: [program, ...args], cwd: tmpdir(), env: { DOCS_URL: 'x' } });
const http = (url: string, headers = {}): PeerTarget => ({ transport: 'http', url, headers });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it('runs a program without a shell, in its folder and with its variables only', async () => {
  const { open, call, send } = setup();
  const connection = id();
  const cwd = folder();
  expect(await call(connection, 'getIssue')).toEqual({ type: 'cold' });
  expect(await open(connection, { ...local('plain', '$(touch /tmp/never)'), cwd, env: { ONLY: '$HOME' } } as PeerTarget)).toMatchObject({ type: 'tools', tools: [{ name: 'getIssue' }] });
  const answer = await call(connection, 'env');
  const { text } = (answer as unknown as { data: { content: { text: string }[] } }).data.content[0]!;
  const seen = JSON.parse(text) as { env: Record<string, string>; cwd: string };
  expect(seen.cwd).toBe(cwd);
  // macOS itself adds the encoding of the system.
  expect(Object.keys(seen.env).filter(name => name !== '__CF_USER_TEXT_ENCODING')).toEqual(['ONLY']);
  expect(seen.env.ONLY).toBe('$HOME');
  expect(await send({ kind: 'list', connection, timeout: 5000 })).toMatchObject({ type: 'tools' });
});

it('says why a program does not work', async () => {
  const { open, call } = setup();
  expect(await open(id(), local('crash'))).toEqual({ type: 'failed', reason: 'exited', detail: 'Error: DOCS_URL is not set' });
  expect(await open(id(), { ...local(), command: '/no/such/program' } as PeerTarget)).toEqual({ type: 'failed', reason: 'program' });
  expect(await open(id(), { ...local(), cwd: '/no/such/folder' } as PeerTarget)).toEqual({ type: 'failed', reason: 'folder' });
  expect(await open(id(), local('silent'), 300)).toEqual({ type: 'failed', reason: 'timeout' });
  const noisy = id();
  expect(await open(noisy, local('noisy'))).toMatchObject({ type: 'tools' });
  // The call was made, so nobody knows whether it did its work.
  expect(await call(noisy, 'exit')).toMatchObject({ type: 'failed', reason: 'exited', dispatched: true });
  expect(await call(noisy, 'getIssue')).toEqual({ type: 'cold' });
  const large = id();
  await open(large, local('plain'));
  expect(await call(large, 'large')).toMatchObject({ type: 'failed', reason: 'tooLarge', dispatched: true });
});

it('waits for the last words of a program that no longer listens', async () => {
  const cwd = folder();
  const transport = new ProgramTransport({ transport: 'stdio', command: '/bin/sh', args: ['-c', 'exec 0<&-; touch deaf; sleep 0.3; echo "No config found" >&2; exit 3'], cwd, env: { PATH: '/usr/bin:/bin' } });
  await transport.start();
  await vi.waitFor(() => { expect(existsSync(join(cwd, 'deaf'))).toBe(true); }, 5000);
  await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })).rejects.toMatchObject({ reason: 'exited', detail: 'No config found' });
});

it('asks the core before a call, stops waiting on time and keeps the connection', async () => {
  const changed = vi.fn();
  const { open, call, send } = setup({ changed });
  const connection = id();
  await open(connection, local('plain'));
  const request = { kind: 'call' as const, connection, name: 'getIssue', arguments: { key: 'PAY-241' }, timeout: 5000 };
  expect(await send(request, { confirm: () => Promise.resolve(false) })).toEqual({ type: 'failed', reason: 'stale' });
  expect(await send(request)).toMatchObject({ type: 'result', data: { content: [{ text: '{"key":"PAY-241"}' }] } });
  expect(await call(connection, 'hang', {}, 200)).toEqual({ type: 'failed', reason: 'timeout', dispatched: true });
  const controller = new AbortController();
  const stopped = send({ ...request, name: 'hang' }, { signal: controller.signal });
  setTimeout(() => { controller.abort(); }, 50);
  expect(await stopped).toMatchObject({ type: 'failed' });
  await call(connection, 'changed');
  await vi.waitFor(() => { expect(changed).toHaveBeenCalledWith(connection); });
  expect(await send(request)).toMatchObject({ type: 'result' });
});

it('ends a program together with everything it started', async () => {
  const { open, pool } = setup();
  const file = join(folder(), 'pid');
  const connection = id();
  await open(connection, local('child', file));
  const pid = Number(readFileSync(file, 'utf8'));
  expect(alive(pid)).toBe(true);
  await pool.release(connection);
  await vi.waitFor(() => { expect(alive(pid)).toBe(false); }, 5000);
});

it.each([true, false])('works with a streamable HTTP server (json: %s)', async json => {
  const { open, call, pool } = setup();
  const server = streamable({ json });
  const { origin, close } = await listen(server.handle);
  const connection = id();
  const target = http(origin + '/mcp');
  expect(await Promise.all([open(connection, target), open(connection, target)])).toMatchObject([
    { type: 'tools', tools: [{ name: 'first' }, { name: 'second' }] }, { type: 'tools' }]);
  expect(server.sessions.size).toBe(1);
  expect(await call(connection, 'first')).toEqual({ type: 'result', data: { content: [{ type: 'text', text: 'ok' }] } });
  expect(await call(connection, 'wrong')).toEqual({ type: 'result', data: { isError: true, content: [{ type: 'text', text: 'No such issue' }] } });
  expect(await call(connection, 'hang', {}, 200)).toEqual({ type: 'failed', reason: 'timeout', dispatched: true });
  // The server was restarted: the call was not made and may be repeated.
  server.sessions.clear();
  const before = server.calls.length;
  expect(await call(connection, 'first')).toEqual({ type: 'cold' });
  expect(server.calls).toHaveLength(before);
  await open(connection, target);
  expect(await call(connection, 'large')).toMatchObject({ type: 'failed', reason: 'tooLarge', dispatched: true });
  await open(connection, target);
  await pool.release(connection);
  expect(server.ended).toHaveLength(1);
  await open(connection, target);
  await close();
  expect(await call(connection, 'first')).toMatchObject({ type: 'failed', reason: 'refused' });
});

it('falls back to the older protocol', async () => {
  const { open, call } = setup();
  const transports = new Map<string, SSEServerTransport>();
  const { origin } = await listen((request, response) => {
    const url = new URL(request.url!, 'http://x');
    if (request.method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', response);
      transports.set(transport.sessionId, transport);
      void toolServer().connect(transport);
    } else if (request.method === 'POST' && url.pathname === '/messages') void transports.get(url.searchParams.get('sessionId')!)!.handlePostMessage(request, response);
    else response.writeHead(404).end();
  });
  const connection = id();
  expect(await open(connection, http(origin + '/sse'))).toMatchObject({ type: 'tools', tools: [{ name: 'first' }, { name: 'second' }] });
  expect(await call(connection, 'first')).toMatchObject({ type: 'result' });
  expect(await open(id(), http(origin + '/none'))).toEqual({ type: 'failed', reason: 'http', detail: 'HTTP 404' });
});

it('sends a key to the server itself only and says when it is wrong', async () => {
  const { open } = setup();
  const seen: string[] = [];
  const other = await listen((request, response) => { seen.push(String(request.headers['x-api-key'])); response.end(); });
  const server = streamable();
  const { origin } = await listen((request, response) => {
    if (request.url === '/away') response.writeHead(307, { location: other.origin + '/mcp' }).end();
    else if (request.url === '/moved') response.writeHead(307, { location: '/mcp' }).end();
    else if (request.headers['x-api-key'] !== 'right') response.writeHead(401).end();
    else server.handle(request, response);
  });
  expect(await open(id(), http(origin + '/mcp'))).toEqual({ type: 'failed', reason: 'key' });
  expect(await open(id(), http(origin + '/mcp', { 'x-api-key': 'old' }))).toEqual({ type: 'failed', reason: 'rejected' });
  expect(await open(id(), http(origin + '/mcp', { 'x-api-key': 'right' }))).toMatchObject({ type: 'tools' });
  expect(await open(id(), http(origin + '/moved', { 'x-api-key': 'right' }))).toMatchObject({ type: 'tools' });
  expect(await open(id(), http(origin + '/away', { 'x-api-key': 'right' }))).toMatchObject({ type: 'failed', reason: 'http' });
  expect(seen).toEqual([]);
});

it('explains answers that are not of the protocol', async () => {
  const { open } = setup();
  const { origin, close } = await listen((request, response) => {
    void body(request).then(() => {
      if (request.url === '/page') response.setHeader('content-type', 'text/html').end('<html>');
      else if (request.url === '/broken') response.setHeader('content-type', 'application/json').end('{');
      else if (request.url === '/slow') { /* Never. */ } else response.writeHead(503).end('internal details');
    });
  });
  expect(await open(id(), http(origin + '/page'))).toEqual({ type: 'failed', reason: 'protocol' });
  expect(await open(id(), http(origin + '/broken'))).toEqual({ type: 'failed', reason: 'protocol' });
  expect(await open(id(), http(origin + '/down'))).toEqual({ type: 'failed', reason: 'http', detail: 'HTTP 503' });
  expect(await open(id(), http(origin + '/slow'), 300)).toEqual({ type: 'failed', reason: 'timeout' });
  await close();
  expect(await open(id(), http(origin + '/down'))).toEqual({ type: 'failed', reason: 'refused' });
  expect(await open(id(), http('https://10.0.0.1/mcp'))).toEqual({ type: 'failed', reason: 'blocked' });
});
