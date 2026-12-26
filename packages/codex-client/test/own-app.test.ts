import { expect, it, vi } from 'vitest';
import { CodexError, openThread, replayTransport, RpcClient, type Transport } from '../src/index.js';

// S7-13: computer use never acts on Flow, and only a thread whose profile asks for it has computer use at all.
function fixture(servers?: object[]) {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (raw: unknown) => void;
  const send = vi.fn((raw: object) => {
    const request = raw as { method: string; id: number };
    if (servers && request.method === 'mcpServerStatus/list') receive({ id: request.id, result: { data: servers, nextCursor: null } });
    else fake.send(raw);
  });
  const transport: Transport = { send, start(listener, closed) { receive = listener; fake.start(listener, closed); }, close: () => fake.close() };
  return { cwd, send, rpc: new RpcClient(transport, () => {}, () => {}) };
}
const code = { developerInstructions: 'Test', access: 'write' as const, files: { profile: 'flow-code', rules: { ':workspace_roots': { '.': 'write' } } } };
const config = (send: ReturnType<typeof vi.fn>) => (send.mock.calls.map(([raw]) => raw as { method: string; params: { config: Record<string, unknown> } })
  .find(raw => raw.method === 'thread/start' || raw.method === 'thread/resume')!).params.config;

it('denies the running build and both Flow ids in the config of a thread with computer use', async () => {
  for (const [ownApps, denied] of [[['com.github.Electron'], ['com.github.Electron', 'org.flow.desktop']],
    [['com.example.Flow'], ['com.example.Flow', 'org.flow.desktop', 'com.github.Electron']], [undefined, ['org.flow.desktop', 'com.github.Electron']],
    [['bad id'], ['org.flow.desktop', 'com.github.Electron']]] as const) {
    const { cwd, rpc, send } = fixture();
    await rpc.initialize();
    await openThread(rpc, cwd, 'workflow', undefined, { developerInstructions: 'Test', ephemeral: true, computer: true, ownApps });
    expect(config(send)).toMatchObject({ 'features.computer_use': true, 'features.plugins': true,
      'computer_use.macos.bundle_ids': Object.fromEntries(denied.map(id => [id, 'deny'])) });
    await rpc.close();
  }
  // A thread without computer use has nothing to deny: its plugins are off.
  const { cwd, rpc, send } = fixture();
  await rpc.initialize();
  await openThread(rpc, cwd, 'workflow', undefined, { developerInstructions: 'Test' });
  expect(config(send)).toMatchObject({ 'features.computer_use': false, 'features.plugins': false });
  expect(config(send)).not.toHaveProperty(['computer_use.macos.bundle_ids']);
  await rpc.close();
});

it('opens a chat or a branch session whose thread lists no computer-use server', async () => {
  for (const [kind, profile] of [['chat', undefined], ['code', code]] as const) {
    const { cwd, rpc, send } = fixture([{ name: 'flow', runtimeStatus: 'connected', tools: {} }, { name: 'docs', runtimeStatus: 'connected' }]);
    await rpc.initialize();
    const { threadId } = await openThread(rpc, cwd, kind, undefined, profile);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'mcpServerStatus/list', params: { threadId } }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
    await rpc.close();
  }
});

it('closes a chat or a branch session whose thread got computer use anyway', async () => {
  const leaks = [{ name: 'computer-use', pluginId: 'computer-use@openai-bundled', runtimeStatus: 'connected' },
    { name: 'cua_repl', pluginId: 'unified-computer-use@openai-bundled', runtimeStatus: 'connected' },
    { name: 'desktop', pluginId: 'computer-use@elsewhere', runtimeStatus: 'starting' }];
  // A process thread too: in state/codex plugins are on, and only its profile may ask for computer use.
  const step = { developerInstructions: 'Test', access: 'write' as const };
  for (const leak of leaks) for (const [kind, profile, resume] of [['chat', undefined, undefined], ['chat', undefined, 'thread-1'], ['code', code, undefined],
    ['workflow', { developerInstructions: 'Test' }, undefined], ['workflow', step, undefined], ['smoke', undefined, undefined]] as const) {
    const { cwd, rpc, send } = fixture([leak]);
    await rpc.initialize();
    await expect(openThread(rpc, cwd, kind, undefined, profile, resume)).rejects.toEqual(new CodexError('unauthorized'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
    // No turn, and no memory setting, on such a thread.
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/memoryMode/set' }));
    await rpc.close();
  }
});

it('opens the Apple Mail view, whose profile asks for computer use, with the plugin server', async () => {
  const { cwd, rpc, send } = fixture([{ name: 'computer-use', pluginId: 'computer-use@openai-bundled', runtimeStatus: 'connected' }]);
  await rpc.initialize();
  await openThread(rpc, cwd, 'workflow', undefined, { developerInstructions: 'Test', ephemeral: true, computer: true });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
  await rpc.close();
});

it('keeps the plugin server of the replay to threads that asked for computer use', async () => {
  const { cwd, rpc } = fixture();
  await rpc.initialize();
  await rpc.call('plugin/install', { marketplacePath: '/x', pluginName: 'computer-use' });
  const chat = await openThread(rpc, cwd, 'chat');
  const desk = await openThread(rpc, cwd, 'workflow', undefined, { developerInstructions: 'Test', ephemeral: true, computer: true });
  expect((await rpc.call('mcpServerStatus/list', { threadId: chat.threadId })).data).toEqual([]);
  expect((await rpc.call('mcpServerStatus/list', { threadId: desk.threadId })).data.map(server => server.name)).toEqual(['computer-use']);
  await rpc.close();
});

it('finds the deny list of apps in the protocol of the pinned Codex', async () => {
  // Fails when an update of Codex drops or renames the key the deny of Flow is written to.
  const { readFile } = await import('node:fs/promises');
  const schema = JSON.parse(await readFile(new URL('../schema/codex_app_server_protocol.v2.schemas.json', import.meta.url), 'utf8')) as
    { definitions: Record<string, { properties?: Record<string, { anyOf?: { $ref?: string }[]; additionalProperties?: { $ref?: string } }>; enum?: string[] }> };
  const { definitions } = schema;
  expect(definitions.Config?.properties?.computer_use?.anyOf).toContainEqual({ $ref: '#/definitions/ComputerUseConfig' });
  expect(definitions.ComputerUseConfig?.properties?.macos?.anyOf).toContainEqual({ $ref: '#/definitions/ComputerUseMacosConfig' });
  expect(definitions.ComputerUseMacosConfig?.properties?.bundle_ids?.additionalProperties).toEqual({ $ref: '#/definitions/AllowDenyRequirement' });
  expect(definitions.AllowDenyRequirement?.enum).toContain('deny');
});
