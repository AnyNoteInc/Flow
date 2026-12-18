import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { Agent, createServer, request as send } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { expect, it, vi } from 'vitest';
import { CodexSession, replayTransport } from '@flow/codex-client';
import { callGateway, toolAuthority, type ExternalOperation } from '@flow/mcp';
import { startGateway } from '@flow/mcp-gateway/server';
import { toolAlias, type ToolLease, type ToolSubject } from '@flow/shared';

async function upstream(server: string) {
  const calls: string[] = [];
  const tools = [{ name: 'search', description: 'Поиск', inputSchema: { type: 'object' as const } }];
  const instance = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (method === 'tools/call') calls.push(params.name);
      const result = method === 'tools/list' ? { tools } :
        { content: [{ type: 'text', text: server }], structuredContent: { server } };
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  const { port } = address;
  async function request(method: string, params: object) {
    const agent = new Agent({ keepAlive: false });
    try {
      return await new Promise<{ tools: typeof tools; structuredContent: { server: string } }>((resolve, reject) => {
        const rpc = send({ host: '127.0.0.1', port, method: 'POST', agent, signal: AbortSignal.timeout(2000) }, response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(chunk));
          response.once('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString()).result));
        });
        rpc.once('error', reject);
        rpc.end(JSON.stringify({ id: randomUUID(), jsonrpc: '2.0', method, params }));
      });
    } finally { agent.destroy(); }
  }
  const catalog = (await request('tools/list', {})).tools as typeof tools;
  return {
    calls, server, close: () => new Promise<void>(resolve => { instance.close(() => resolve()); instance.closeAllConnections(); }),
    tools: (active: () => boolean): ExternalOperation[] => catalog.map(tool => ({
      description: { ...tool, name: toolAlias(server, tool.name) },
      policy: () => active() ? 'allow' : 'deny',
      parse: args => args,
      run: async args => (await request('tools/call', { name: tool.name, arguments: args })).structuredContent,
    })),
  };
}

it('checks pinned app-server messages and isolates two recorded threads through one gateway and two loopback peers', async () => {
  const root = join(import.meta.dirname, '../../..');
  const [schema, extended, versions, home] = await Promise.all([
    readFile(join(root, 'packages/codex-client/schema/ClientRequest.json'), 'utf8'),
    readFile(join(root, 'packages/codex-client/test/experimental-memory.json'), 'utf8'),
    readFile(join(root, 'versions.json'), 'utf8'), mkdtemp(join(tmpdir(), 'flow-thread-probe-')),
  ]);
  const version = JSON.parse(versions).codex;
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const memory = JSON.parse(extended);
  expect(memory.version).toBe(version);
  const validate = ajv.compile(JSON.parse(schema));
  const experimental = ajv.compile(memory.request);
  const control = (method: string, params?: unknown) => validate({ id: 1, method, ...(params !== undefined ? { params } : {}) });
  expect(control('config/mcpServer/reload')).toBe(true);
  expect(control('turn/start', { threadId: randomUUID(), input: [{ type: 'text', text: 'Test', text_elements: [] },
    { type: 'skill', name: 'example', path: join(home, 'skills/example/SKILL.md') }] })).toBe(true);
  expect(control('mcpServer/tool/call', { server: 'flow', tool: 'search' })).toBe(false);
  const [left, right] = await Promise.all([upstream('docs'), upstream('tasks')]);
  let docs = true, extra = false, supported = true;
  const authority = toolAuthority({
    operations: () => ({}), policy: () => 'deny', sensitive: () => false, current: () => true, audit: () => {},
    isolated: () => supported,
    external(subject) {
      if (!supported) throw new Error('Cannot isolate');
      return subject.role === 'analyst' ? [...left.tools(() => docs), ...(extra ? right.tools(() => true) : [])] :
        subject.role === 'reviewer' ? right.tools(() => true) : [];
    },
  });
  const gateway = await startGateway(() => {}, authority.respond);
  const leases = new Map<string, ToolLease>();
  const session = randomUUID();
  const issue = (role: ToolSubject['role'], threadId: string = randomUUID()) => authority.issue(gateway.endpoint, {
    session, account: 'b'.repeat(64), threadId, role, workflowId: 'digest', runId: randomUUID(),
  });
  const clients: CodexSession[] = [];
  const sent: object[] = [];
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  const active = new Set<string>();
  async function exercise(role: 'reviewer' | 'analyst', server: typeof left) {
    const name = toolAlias(server.server, 'search');
    const calls = [{ name, arguments: {} }];
    const transport = replayTransport(home, version, { turns: [{ input: role, calls, answer: 'ok', duration: 15 }] },
      async (threadId, [call], signal) => {
        const lease = leases.get(role)!;
        expect(lease.threadId).toBe(threadId);
        expect(control('mcpServerStatus/list', { threadId, serverName: 'flow' })).toBe(true);
        expect(control('mcpServer/tool/call', { threadId, server: 'flow', tool: name, arguments: {} })).toBe(true);
        expect(await callGateway(lease)).toMatchObject({ tools: [{ name }] });
        expect(await callGateway(lease, call, signal)).toEqual({ server: server.server });
        active.add(threadId);
        try { await hold; } finally { active.delete(threadId); }
      });
    const client = new CodexSession({ ...transport, send(message) { sent.push(message); transport.send(message); } },
      { home, cwd: home, version });
    clients.push(client);
    await client.initialize();
    return client.workflow(randomUUID(), home, role, { model: 'default', developerInstructions: role },
      async threadId => { leases.set(role, issue(role, threadId).lease); });
  }
  const visible = async (lease: ToolLease) => ((await callGateway(lease)).tools as { name: string }[]).map(row => row.name);
  const both = Promise.allSettled([exercise('analyst', left), exercise('reviewer', right)]);
  try {
    await vi.waitFor(() => expect(active.size).toBe(2), { timeout: 6000 });
    const checked = sent.filter((entry): entry is { id: number; method: string } => 'id' in entry);
    expect(checked.filter(row => row.method === 'thread/start')).toHaveLength(2);
    for (const row of checked) expect(row.method.startsWith('thread/memory') ? experimental(row) : validate(row), row.method).toBe(true);
    const first = leases.get('analyst')!, other = leases.get('reviewer')!;
    const target = { name: toolAlias('tasks', 'search'), arguments: {} };
    extra = true;
    expect(await visible(first)).toEqual(['ext_docs__search']);
    const next = issue('analyst');
    expect(await visible(next.lease)).toEqual(['ext_docs__search', 'ext_tasks__search']);
    await expect(callGateway(first, target)).rejects.toThrow();
    await expect(callGateway({ ...first, threadId: other.threadId }, { ...target, name: 'ext_docs__search' })).rejects.toThrow();
    docs = false;
    authority.refresh();
    docs = true;
    expect(await visible(first)).toEqual([]);
    expect(await visible(other)).toEqual(['ext_tasks__search']);
    await expect(callGateway(first, { ...target, name: 'ext_docs__search' })).rejects.toThrow();
    next.release();
    await expect(callGateway(next.lease, target)).rejects.toThrow();
    supported = false;
    authority.refresh();
    expect(await visible(other)).toEqual([]);
    expect(await visible(issue('analyst').lease)).toEqual([]);
    supported = true;
    await expect(callGateway(other, target)).rejects.toThrow();
    expect(left.calls).toEqual(['search']);
    expect(right.calls).toEqual(['search']);
    expect(active).toEqual(new Set([first.threadId, other.threadId]));
    resume();
    expect(await both).toMatchObject([{ status: 'fulfilled', value: { threadId: first.threadId } },
      { status: 'fulfilled', value: { threadId: other.threadId } }]);
  } finally {
    resume();
    await both;
    authority.clear();
    await Promise.all(clients.map(client => client.close()));
    await Promise.all([gateway.close(), left.close(), right.close()]);
    await rm(home, { recursive: true, force: true });
  }
}, 20_000);
