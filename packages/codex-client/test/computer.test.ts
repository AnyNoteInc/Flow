import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexSession, inspectComputerUse, installComputerUse, marketplaceFile, marketplaceRoot, replayTransport, RpcClient } from '../src/index.js';

type Discovery = (threadId?: string) => { result: object } | { error: object };

function fixture(name: 'computer-use' | 'unified-computer-use', plugin = {}, server: Record<string, unknown> | Discovery = {},
  path = marketplaceFile('/flow')) {
  const id = name + '@openai-bundled';
  const serverName = name === 'computer-use' ? 'computer-use' : 'cua_repl';
  const fake = replayTransport('/flow', 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (value: unknown) => void;
  const send = vi.fn((message: object) => {
    const request = message as { id: number; method: string; params?: { threadId?: string } };
    if (request.method === 'plugin/installed') receive({ id: request.id, result: { marketplaces: [{
      name: 'openai-bundled', path, plugins: [{ name, id, enabled: true, installed: true,
        source: { type: 'local', path: join(marketplaceRoot('/flow'), 'plugins', name) }, installPolicy: 'AVAILABLE', availability: 'AVAILABLE', ...plugin }],
    }] } });
    else if (request.method === 'mcpServerStatus/list') {
      if (typeof server === 'function') receive({ id: request.id, ...server(request.params?.threadId) });
      else receive({ id: request.id, result: { data: [{
        name: serverName, pluginId: id, tools: { [serverName === 'cua_repl' ? 'js' : 'get_app_state']: {} },
        runtimeStatus: 'connected', ...server,
      }] } });
    }
    else fake.send(message);
  });
  const rpc = new RpcClient({
    start(listener, closed) { receive = listener; fake.start(listener, closed); },
    send, close: () => fake.close(),
  }, () => {}, () => {});
  return { rpc, send };
}

it.each(['computer-use', 'unified-computer-use'] as const)('accepts a trusted %s catalog and only requests tool metadata', async name => {
  const { rpc, send } = fixture(name);
  expect(await inspectComputerUse(rpc, '/flow')).toMatchObject({ name, installed: true, enabled: true, mcpReady: true });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'mcpServerStatus/list' }));
  await rpc.close();
});

it.each([{ pluginId: 'wrong' }, { tools: {} }, { tools: { js: {} } }, { toolsError: 'private' }, { runtimeStatus: 'failed' },
  { runtimeStatus: null, serverInfo: {} }, { name: 'other' }, { environmentId: 'remote' },
  { authStatus: 'notLoggedIn' }])('does not trust a missing or unrelated runtime (%#)', async server => {
  const { rpc } = fixture('computer-use', {}, server);
  const status = await inspectComputerUse(rpc, '/flow');
  expect(status.mcpReady).toBe(false);
  expect(status.serverDisabled).toBeUndefined();
  expect(JSON.stringify(status)).not.toContain('private');
  await rpc.close();
});

const endpoint = { name: 'cua_repl', pluginId: 'unified-computer-use@openai-bundled', environmentId: 'local' };
const cached = { result: { data: [{ ...endpoint, runtimeStatus: null, tools: {} }] } };
const disabled = { ...endpoint, runtimeStatus: 'disabled', tools: {} };
const connected = { ...endpoint, runtimeStatus: 'connected', tools: { js: {} } };

it.each(['computer-use', 'unified-computer-use'] as const)('reports an explicitly disabled %s server without installing or probing it', async name => {
  const { rpc, send } = fixture(name, {}, { runtimeStatus: 'disabled', tools: {} });
  const status = await inspectComputerUse(rpc, '/flow', '/flow/chat');
  expect(status).toMatchObject({ name, installed: true, enabled: true, serverDisabled: true, mcpReady: false });
  expect(send).toHaveBeenCalledTimes(2);
  await rpc.close();
});

it.each([
  { reply: { result: { data: [disabled] } }, ready: false, off: true },
  { reply: { result: { data: [connected] } }, ready: true, off: undefined },
  { reply: { result: { data: [{ ...connected, tools: { get_app_state: {} } }] } }, ready: false, off: undefined },
  { reply: { error: { message: 'private' } }, ready: false, off: undefined },
  { reply: { result: { data: [] } }, ready: false, off: undefined },
])('uses the ephemeral runtime status and always releases the thread without tool calls (%#)', async ({ reply, ready, off }) => {
  const { rpc, send } = fixture('unified-computer-use', {}, threadId => threadId ? reply : cached);
  const status = await inspectComputerUse(rpc, '/flow', '/flow/chat');
  expect(status.mcpReady).toBe(ready);
  expect(status.serverDisabled).toBe(off);
  expect(JSON.stringify(status)).not.toContain('private');
  const calls = send.mock.calls.map(([message]) => message as { method: string; params: { threadId?: string } });
  expect(calls.map(call => call.method)).toEqual([
    'plugin/installed', 'mcpServerStatus/list', 'thread/start', 'mcpServerStatus/list', 'thread/unsubscribe',
  ]);
  expect(calls[2]?.params).toMatchObject({ ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
    config: { 'features.memories': false, 'features.shell_tool': false, 'web_search': 'disabled',
      'computer_use.macos.bundle_ids': { 'org.flow.desktop': 'deny', 'com.github.Electron': 'deny' } } });
  expect(calls[3]?.params).toEqual({ serverName: 'cua_repl', threadId: expect.any(String) });
  expect(calls[4]?.params.threadId).toBe(calls[3]?.params.threadId);
  await rpc.close();
});

it.each([
  { data: [connected, disabled] }, { data: [disabled, disabled] }, { data: [connected, connected] },
  { data: [connected, { ...disabled, pluginId: 'other' }] },
  { data: [connected], nextCursor: 'more' }, { data: [disabled], nextCursor: 'more' },
  { data: [{ ...disabled, pluginId: 'other' }] }, { data: [{ ...disabled, environmentId: 'remote' }] },
  { data: [{ ...disabled, authStatus: 'notLoggedIn' }] }, { data: [{ ...disabled, toolsError: 'unavailable' }] },
  { data: [{ ...connected, environmentId: 'remote' }] },
])('cannot trust ambiguous or foreign discovery metadata from either list (%#)', async result => {
  for (const scoped of [false, true]) {
    const { rpc, send } = fixture('unified-computer-use', {}, threadId => scoped && !threadId ? cached : { result });
    const status = await inspectComputerUse(rpc, '/flow', '/flow/chat');
    expect(status.mcpReady).toBe(false);
    expect(status.serverDisabled).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(scoped ? 5 : 2);
    await rpc.close();
  }
});

it('rejects an untrusted marketplace claiming to be the desktop bundle', async () => {
  const { rpc, send } = fixture('computer-use', {}, {}, '/other/marketplace.json');
  expect((await inspectComputerUse(rpc, '/flow')).installed).toBe(false);
  expect(send).toHaveBeenCalledOnce();
  await rpc.close();
});

it('respects restrictions without invoking installation', async () => {
  const { rpc } = fixture('computer-use', { availability: 'DISABLED_BY_ADMIN' });
  const prepare = vi.fn();
  await expect(installComputerUse(rpc, '/flow', { action: 'install', authorize: vi.fn(), prepare, verifyPrepared: () => true, verify: () => true })).rejects.toMatchObject({ code: 'unauthorized' });
  expect(prepare).not.toHaveBeenCalled();
  await rpc.close();
});

it('will not escalate a reload confirmation into a new installation', async () => {
  const { rpc } = fixture('computer-use', { installed: false, enabled: false });
  const prepare = vi.fn();
  await expect(installComputerUse(rpc, '/flow', { action: 'reload', authorize: vi.fn(), prepare, verifyPrepared: () => true, verify: () => true }))
    .rejects.toMatchObject({ code: 'unauthorized' });
  expect(prepare).not.toHaveBeenCalled();
  await rpc.close();
});

it('rejects a plugin with the expected name but a different source', async () => {
  const { rpc } = fixture('computer-use', { source: { type: 'local', path: '/other' } });
  expect((await inspectComputerUse(rpc, '/flow')).installed).toBe(false);
  await rpc.close();
});


it('accepts canonical marketplace, plugin and installedRoot paths below a symlinked home parent', async () => {
  const { mkdir, mkdtemp, realpath, rm, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'flow-computer-test-'));
  try {
    const real = join(root, 'real');
    await mkdir(join(real, 'codex'), { recursive: true });
    await symlink(real, join(root, 'alias'), 'junction');
    const home = join(root, 'alias/codex');
    const transport = replayTransport(await realpath(home), 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
    const rpc = new RpcClient(transport, () => {}, () => {});
    const result = await installComputerUse(rpc, home, {
      action: 'install', authorize: vi.fn(), prepare: async () => 'computer-use', verifyPrepared: () => true, verify: () => true,
    });
    expect(result).toMatchObject({ installed: true, enabled: true, mcpReady: true });
    await rpc.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});


it.each([
  ['marketplace/add', 'plugin/install'],
  ['plugin/install', 'config/mcpServer/reload'],
])('stops installation on account/updated during %s, before %s', async (boundary, forbidden) => {
  const home = process.cwd();
  const fake = replayTransport(home, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  const methods: string[] = [];
  let receive!: (raw: unknown) => void;
  const client = new CodexSession({
    start(listener, closed) { receive = listener; fake.start(listener, closed); },
    send(raw) {
      const { method } = raw as { method: string };
      methods.push(method);
      if (method === boundary) receive({ method: 'account/updated', params: {} });
      fake.send(raw);
    },
    close: () => fake.close(),
  }, { cwd: home, home, version: 'test' });
  try {
    await client.initialize();
    await expect(client.computerUse({
      action: 'install', prepare: async () => 'computer-use', verifyPrepared: () => true, verify: () => true,
    })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(methods).toContain(boundary);
    expect(methods).not.toContain(forbidden);
  } finally { await client.close(); }
});
