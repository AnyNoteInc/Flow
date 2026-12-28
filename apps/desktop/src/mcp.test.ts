import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRedactor, type SessionLogger } from '@flow/logging';
import { toolAuthority } from '@flow/mcp';
import { toolAlias, type McpEndpoint, type ToolLease, type ToolSubject } from '@flow/shared';
import { startMcp, restartDelay, type GatewayProcess } from './mcp';
import { httpServer, serverFixture } from './mcp-fixture';
import { externalTools } from './tool-access';

const logs = { log: vi.fn() } as unknown as SessionLogger;
const over: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const end of over.splice(0).reverse()) await end();
});

// The gateway as it ships, in a process of its own. Only the port of `utilityProcess` is played by Node.
const port = `process.parentPort = { postMessage: message => process.send(message), on: (_event, receive) => process.on('message', data => receive({ data })) };
process.on('disconnect', () => process.exit());`;
function gatewayProcess(): GatewayProcess & { child: ChildProcess } {
  const child = fork(join(import.meta.dirname, '../../mcp-gateway/dist/index.js'), [], {
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(port)], env: { FLOW_MCP_LOOPBACK: '1' }, stdio: 'ignore' });
  child.setMaxListeners(20);
  return { child, pid: child.pid, postMessage: message => { child.send(message as object); }, on: (event, receive) => child.on(event, receive), once: (event, ended) => child.once(event, ended), kill: () => child.kill() };
}
/** What Codex does: one request with the lease of its conversation. */
async function ask({ endpoint, grantToken, threadId, session }: ToolLease, method: string, params: object = {}) {
  const response = await fetch('http://127.0.0.1:' + endpoint.port + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { authorization: 'Bearer ' + endpoint.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25',
      'x-flow-lease': grantToken, 'x-flow-thread': threadId, 'x-flow-session': session } });
  return await response.json() as { result?: { tools?: { name: string }[]; structuredContent?: Record<string, unknown> }; error?: { code: number } };
}

it('gives the next message a server switched on meanwhile, takes a right away at once, keeps one connection and comes back after a crash', async () => {
  const site = await httpServer();
  over.push(() => site.close());
  const children: ChildProcess[] = [], lost = vi.fn(), back = vi.fn<(endpoint?: McpEndpoint) => void>();
  const gateway = await startMcp({ logs, redactor: createRedactor(), lost, back, session: vi.fn(), changed: vi.fn(),
    fork: () => { const started = gatewayProcess(); children.push(started.child); return started; },
    tools: { respond: frame => authority.respond(frame), denied: () => {}, clear: () => { authority.clear(); } } });
  over.push(() => gateway.close());
  const app = await serverFixture({ mode: 'live', upstream: gateway.upstream });
  over.push(() => app.close());
  const external = externalTools({ home: app.home, db: app.db, servers: app.servers, redactor: app.redactor, owner: app.user, current: () => true, ready: gateway.available,
    reviewed: vi.fn(), decided: vi.fn(), changed: vi.fn(), permissionsChanged: () => { authority.refresh(); } });
  const authority = toolAuthority({ operations: () => ({}), external: external.operations, isolated: gateway.available, policy: () => 'deny', sensitive: () => false, audit: vi.fn(), current: () => true });
  const subject: ToolSubject = { role: 'chat', area: 'personal', session: randomUUID(), threadId: randomUUID(), account: app.user(), conversation: randomUUID() };
  const turn = () => authority.issue(gateway.endpoint()!, subject, { stable: true });
  const names = async (lease: ToolLease) => (await ask(lease, 'tools/list')).result!.tools!.map(tool => tool.name).sort();
  const search = toolAlias('docs', 'search'), read = (lease: ToolLease) => ask(lease, 'tools/call', { name: search, arguments: { query: 'PAY-241' } });
  const found = { result: { structuredContent: { untrustedText: expect.stringContaining('PAY-241') } } };
  const opened = () => site.requests.filter(item => item.method === 'initialize').length;

  const first = turn();
  expect(await names(first.lease)).toEqual([]);
  app.write('[mcp_servers.docs]\nurl = "' + site.url + '"\n');
  expect(await app.act('connect')).toMatchObject({ ok: true });
  // The turn that runs keeps its list; the next one has the server, under a key that makes Codex read the list again.
  expect(await names(first.lease)).toEqual([]);
  first.release();
  const second = turn();
  expect(second.lease.grantToken).not.toBe(first.lease.grantToken);
  expect(await names(second.lease)).toEqual(['add_comment', 'get_issue', 'search'].map(tool => toolAlias('docs', tool)));
  expect(await read(second.lease)).toMatchObject(found);
  second.release();
  expect(await read(second.lease)).toHaveProperty('error');

  const third = turn();
  expect(third.lease.grantToken).toBe(second.lease.grantToken);
  expect(await read(third.lease)).toMatchObject(found);
  expect(opened()).toBe(1);
  const forbid = async (policy: 'deny' | 'allow') => {
    const { epoch } = await external.handlers['mcp.permissions']!({ generation: 7 });
    const { path, revision, digest } = app.card();
    await external.handlers['mcp.setPermission']!({ generation: 7, epoch, path, revision, digest, change: { kind: 'tools', tools: ['search'], policy } });
  };
  await forbid('deny');
  expect(await read(third.lease)).toHaveProperty('error');
  expect(await names(third.lease)).not.toContain(search);
  await forbid('allow');
  // Taken away for good from the turn that runs, back in the next one.
  expect(await read(third.lease)).toHaveProperty('error');
  third.release();
  const fourth = turn();
  expect(await read(fourth.lease)).toMatchObject(found);
  expect(opened()).toBe(1);
  await app.act('disable');
  expect(await read(fourth.lease)).toHaveProperty('error');
  expect(await names(fourth.lease)).toEqual([]);
  fourth.release();
  await app.act('connect');
  expect(opened()).toBe(2);

  const before = gateway.endpoint()!, late = turn();
  children[0]!.kill('SIGKILL');
  await vi.waitFor(() => { expect(lost).toHaveBeenCalledOnce(); });
  expect(gateway.available()).toBe(false);
  await expect(ask(late.lease, 'tools/list')).rejects.toThrow();
  expect(await gateway.upstream.request({ kind: 'list', connection: 'a'.repeat(64), timeout: 1000 }, { signal: new AbortController().signal })).toEqual({ type: 'failed', reason: 'gateway' });
  await vi.waitFor(() => { expect(back).toHaveBeenCalledOnce(); }, 10_000);
  expect(back.mock.calls[0]![0]).toEqual(gateway.endpoint());
  expect(gateway.endpoint()!.token).not.toBe(before.token);
  // The new process has no connection yet: the first call opens it.
  expect(await read(turn().lease)).toMatchObject(found);
  expect(opened()).toBe(3);
}, 60_000);

it('starts the gateway again later and later, tells once that it will not be back soon, and stops with the application', async () => {
  vi.useFakeTimers();
  expect([0, 1, 2, 6, 7, 40].map(restartDelay)).toEqual([500, 1000, 2000, 32_000, 60_000, 60_000]);
  const children: (EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> })[] = [];
  let works = true;
  const ready = { type: 'ready', endpoint: { port: 4321, token: 'a'.repeat(64) } };
  const tools = { respond: vi.fn(), denied: vi.fn(), clear: vi.fn() }, lost = vi.fn(), back = vi.fn();
  const gateway = await (async () => {
    const start = startMcp({ logs, redactor: createRedactor(), tools, lost, back, session: vi.fn(), changed: vi.fn(), fork() {
      const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
      children.push(child);
      queueMicrotask(() => { if (works) child.emit('message', ready); else child.emit('exit'); });
      return child;
    } });
    return start;
  })();
  expect(gateway.available()).toBe(true);
  works = false;
  children[0]!.emit('exit');
  expect([lost, tools.clear].map(item => item.mock.calls.length)).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(499);
  expect(children).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(children).toHaveLength(2);
  expect(back).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(children).toHaveLength(3);
  expect(back.mock.calls).toEqual([[]]);
  await vi.advanceTimersByTimeAsync(2000 + 4000);
  expect(children).toHaveLength(5);
  works = true;
  await vi.advanceTimersByTimeAsync(8000);
  expect(back.mock.calls).toEqual([[], [ready.endpoint]]);
  // It worked for a while: the next crash is a new story.
  await vi.advanceTimersByTimeAsync(60_000);
  children.at(-1)!.emit('exit');
  await vi.advanceTimersByTimeAsync(500);
  expect(children).toHaveLength(7);
  expect(lost).toHaveBeenCalledTimes(2);
  works = false;
  children.at(-1)!.emit('exit');
  await gateway.close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(children).toHaveLength(7);
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
it.each(['SIGTERM', 'SIGKILL'] as const)('ends the programs of a gateway that is gone · %s', async signal => {
  const children: ChildProcess[] = [], lost = vi.fn();
  const gateway = await startMcp({ logs, redactor: createRedactor(), lost, back: vi.fn(), session: vi.fn(), changed: vi.fn(),
    fork: () => { const started = gatewayProcess(); children.push(started.child); return started; }, tools: { respond: vi.fn(), denied: vi.fn(), clear: vi.fn() } });
  over.push(() => gateway.close());
  const app = await serverFixture({ mode: 'live', upstream: gateway.upstream });
  over.push(() => app.close());
  // It hears neither the end of its input nor a polite signal, and has a child of its own, as npx does.
  const file = join(app.home, 'pids'), program = join(import.meta.dirname, '../../mcp-gateway/test/support/program.mjs');
  app.write(`[mcp_servers.docs]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([program, 'child', file])}\n`);
  expect(await app.act('connect')).toMatchObject({ ok: true });
  const child = Number(readFileSync(file, 'utf8')), parent = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(child)], { encoding: 'utf8' }));
  over.push(() => { for (const pid of [parent, child]) try { process.kill(pid, 'SIGKILL'); } catch { /* Gone, as it should be. */ } });
  expect([alive(parent), alive(child)]).toEqual([true, true]);
  await vi.waitFor(() => { expect(gateway.programs()).toBe(1); });
  children[0]!.kill(signal);
  await vi.waitFor(() => { expect(lost).toHaveBeenCalledOnce(); });
  await vi.waitFor(() => { expect([alive(parent), alive(child)]).toEqual([false, false]); }, 3000);
  expect(gateway.programs()).toBe(0);
}, 30_000);
