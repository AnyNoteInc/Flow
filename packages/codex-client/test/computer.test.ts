import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexSession, inspectComputerUse, installComputerUse, marketplaceFile, marketplaceRoot, replayTransport, RpcClient } from '../src/index.js';

function fixture(name: 'computer-use' | 'unified-computer-use', plugin = {}, server = {}, path = marketplaceFile('/flow')) {
  const id = name + '@openai-bundled';
  const serverName = name === 'computer-use' ? 'computer-use' : 'cua_repl';
  const fake = replayTransport('/flow', 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (value: unknown) => void;
  const send = vi.fn((message: object) => {
    const request = message as { id: number; method: string };
    if (request.method === 'plugin/installed') receive({ id: request.id, result: { marketplaces: [{
      name: 'openai-bundled', path, plugins: [{ name, id, enabled: true, installed: true,
        source: { type: 'local', path: join(marketplaceRoot('/flow'), 'plugins', name) }, installPolicy: 'AVAILABLE', availability: 'AVAILABLE', ...plugin }],
    }] } });
    else if (request.method === 'mcpServerStatus/list') receive({ id: request.id, result: { data: [{
      name: serverName, pluginId: id, tools: { sample: {} }, runtimeStatus: 'connected', ...server,
    }] } });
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

it.each([{ pluginId: 'wrong' }, { tools: {} }, { toolsError: 'private' }, { runtimeStatus: 'failed' },
  { runtimeStatus: null, serverInfo: {} }, { name: 'other' }, { authStatus: 'notLoggedIn' }])('does not trust a missing or unrelated runtime (%#)', async server => {
  const { rpc } = fixture('computer-use', {}, server);
  const status = await inspectComputerUse(rpc, '/flow');
  expect(status.mcpReady).toBe(false);
  expect(JSON.stringify(status)).not.toContain('private');
  await rpc.close();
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
