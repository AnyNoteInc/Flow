import { expect, it, vi } from 'vitest';
import { CodexError, openThread, replayTransport, RpcClient, type Transport } from '../src/index.js';

// S7-13, S8-08: only a thread whose profile asks for it has Computer Use, and never through a plugin of Codex.
function fixture(servers: object[] = []) {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (raw: unknown) => void;
  const send = vi.fn((raw: object) => {
    const request = raw as { method: string; id: number };
    if (request.method === 'mcpServerStatus/list') receive({ id: request.id, result: { data: servers, nextCursor: null } });
    else fake.send(raw);
  });
  const transport: Transport = { send, start(listener, closed) { receive = listener; fake.start(listener, closed); }, close: () => fake.close() };
  return { cwd, send, rpc: new RpcClient(transport, () => {}, () => {}) };
}
const code = { developerInstructions: 'Test', access: 'write' as const, files: { profile: 'flow-code', rules: { ':workspace_roots': { '.': 'write' } } } };
const desktop = { profile: 'flow-chat', rules: { ':minimal': 'read', ':workspace_roots': { '.': 'read' } } };
const runtime = { name: 'cua_repl', runtimeStatus: 'connected', tools: { js: {} } };

it('opens a chat or a branch session whose thread lists no Computer Use server', async () => {
  for (const [kind, profile] of [['chat', undefined], ['code', code]] as const) {
    const { cwd, rpc, send } = fixture([{ name: 'flow', runtimeStatus: 'connected', tools: {} }, { name: 'docs', runtimeStatus: 'connected' }]);
    await rpc.initialize();
    const { threadId } = await openThread(rpc, cwd, kind, undefined, profile);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/start', params: expect.objectContaining({ approvalPolicy: 'never',
      config: expect.objectContaining({ 'features.computer_use': false, 'features.plugins': false }) }) }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'mcpServerStatus/list', params: { threadId } }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
    await rpc.close();
  }
});

it('closes any thread that got Computer Use without asking for it', async () => {
  const leaks = [runtime, { name: 'computer-use', pluginId: 'computer-use@openai-bundled', runtimeStatus: 'connected' },
    { name: 'cua_repl', pluginId: 'unified-computer-use@openai-bundled', runtimeStatus: 'connected' },
    { name: 'desktop', pluginId: 'computer-use@elsewhere', runtimeStatus: 'starting' }];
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

it('gives the runtime to a chat or the view of Apple Mail that asks for it, and never next to a shell', async () => {
  for (const [kind, profile, resume] of [['chat', { developerInstructions: 'Rules', desktop }, undefined], ['chat', { developerInstructions: 'Rules', desktop }, 'thread-1'],
    ['workflow', { developerInstructions: 'Mail', ephemeral: true as const, desktop }, undefined]] as const) {
    const { cwd, rpc, send } = fixture([runtime]);
    await rpc.initialize();
    await openThread(rpc, cwd, kind, undefined, profile, resume);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
    await rpc.close();
  }
  for (const [kind, profile] of [['code', { ...code, desktop }], ['workflow', { developerInstructions: 'Test', access: 'read' as const, desktop }],
    ['smoke', { developerInstructions: 'Test', desktop }]] as const) {
    const { cwd, rpc, send } = fixture([runtime]);
    await rpc.initialize();
    await expect(openThread(rpc, cwd, kind, undefined, profile)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/start' }));
    await rpc.close();
  }
});

it('finds what Computer Use needs in the protocol of the pinned Codex', async () => {
  // Fails when an update of Codex drops or renames a request, a policy or a setting Flow relies on.
  const { readFile } = await import('node:fs/promises');
  type Definition = { enum?: string[]; properties?: Record<string, { anyOf?: object[]; additionalProperties?: object }> };
  const { definitions } = JSON.parse(await readFile(new URL('../schema/codex_app_server_protocol.v2.schemas.json', import.meta.url), 'utf8')) as
    { definitions: Record<string, Definition | undefined> };
  expect(definitions.Config?.properties?.computer_use?.anyOf).toContainEqual({ $ref: '#/definitions/ComputerUseConfig' });
  expect(definitions.ComputerUseMacosConfig?.properties?.bundle_ids?.additionalProperties).toEqual({ $ref: '#/definitions/AllowDenyRequirement' });
  expect(definitions.AllowDenyRequirement?.enum).toContain('deny');
  expect(JSON.stringify(definitions.AskForApproval)).toContain('mcp_elicitations');
  expect(JSON.stringify(definitions.ApprovalsReviewer)).toContain('"user"');
  expect(Object.keys(definitions)).toEqual(expect.arrayContaining(['McpServerToolCallParams', 'AgentMessageDeltaNotification', 'ItemStartedNotification']));
});
