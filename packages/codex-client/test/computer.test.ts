import { afterEach, expect, it, vi } from 'vitest';
import { CodexSession, readComputerPrompt, type ChatTurn, type Transport } from '../src/index.js';

// S8-08: a scripted app-server with the messages of the pinned Codex and of the runtime of the ChatGPT app. No application is started.
const cwd = process.cwd();
const profile = { profile: 'flow-chat', rules: { ':minimal': 'read', ':workspace_roots': { '.': 'read' } } };
const runtime = { name: 'cua_repl', pluginId: null, environmentId: null, runtimeStatus: 'connected', tools: { js: {}, js_reset: {}, turn_ended: {} } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- requests are read field by field below
type Request = { id: number; method: string; params: Record<string, any>; result?: unknown; error?: unknown };
const question = (change: object = {}, meta: object = {}) => ({ threadId: 'thread', turnId: 'turn', serverName: 'cua_repl', mode: 'form',
  message: 'Allow Computer Use to use Mail?', requestedSchema: { type: 'object', properties: {} }, ...change,
  _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', connector_name: 'Computer Use', tool_name: 'click', tool_title: 'Click',
    tool_params: { app: 'com.apple.mail' }, tool_params_display: [{ name: 'app', display_name: 'App', value: 'Mail' }], riskLevel: 'high', persist: ['always'], ...meta } });

function server(options: { servers?: object[]; opened?: object; first?: object[] } = {}) {
  let receive!: (raw: unknown) => void;
  const requests: Request[] = [], answers: Request[] = [];
  const transport: Transport = {
    start(listener) { receive = listener; },
    send(raw) {
      const { id, method, params, ...reply } = raw as Request;
      if (!method) { answers.push({ id, method, params, ...reply }); return; }
      requests.push({ id, method, params });
      const respond = (result: object) => queueMicrotask(() => receive({ id, result }));
      if (method === 'initialize') return respond({ userAgent: 'flow/test (scripted)', codexHome: cwd });
      if (method === 'account/read') return respond({ account: { type: 'chatgpt', planType: 'plus' }, userId: 'person' });
      if (method === 'thread/start' || method === 'thread/resume') {
        const active = params.config?.default_permissions;
        return respond({ thread: { id: 'thread' }, model: 'model', cwd, sandbox: { type: 'readOnly', networkAccess: false },
          approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer ?? 'user', ...(active && { activePermissionProfile: { id: active } }), ...options.opened });
      }
      if (method === 'mcpServerStatus/list') return respond({ data: options.servers ?? [runtime] });
      if (method === 'thread/memory/read') return respond({ summary: null });
      if (method === 'turn/start') return queueMicrotask(() => { for (const message of [{ id, result: { turn: { id: 'turn', status: 'inProgress' } } }, ...options.first ?? []]) receive(message); });
      if (method === 'thread/unsubscribe') return respond({ status: 'unsubscribed' });
      if (method === 'mcpServer/tool/call') return respond({ content: [{ type: 'text', text: 'state' }] });
      respond({});
    },
    async close() {},
  };
  const push = (method: string, params: object) => receive({ method, params: { threadId: 'thread', ...params } });
  let next = 100;
  /** The runtime asks through Codex; resolves with the reply Flow gives. */
  async function ask(params: object) {
    const id = next++;
    receive({ id, method: 'mcpServer/elicitation/request', params });
    await vi.waitFor(() => expect(answers.some(reply => reply.id === id)).toBe(true));
    return answers.find(reply => reply.id === id)!;
  }
  const sent = (method: string) => requests.filter(request => request.method === method);
  const finish = (text = 'done') => {
    push('item/completed', { turnId: 'turn', item: { type: 'agentMessage', id: 'final', text, phase: 'final_answer' } });
    push('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  };
  return { transport, sent, push, ask, answers, finish, raw: (message: object) => { receive(message); } };
}
const memory = { enabled: true, disableOnExternalContext: true, minimumRemaining: 30 };
const sessions: CodexSession[] = [];
afterEach(async () => { vi.useRealTimers(); for (const session of sessions.splice(0)) await session.close(); });
async function chat(options: Parameters<typeof server>[0] = {}, limits: { idleTimeout?: number; turnTimeout?: number } = {}, turn: Partial<ChatTurn> = {}) {
  const codex = server(options);
  const session = new CodexSession(codex.transport, { cwd, home: cwd, version: 'test', instructions: 'Rules', ...limits });
  sessions.push(session);
  await session.initialize();
  const decide = vi.fn<NonNullable<ChatTurn['ask']>>(async () => true);
  const progress = vi.fn(), lost = vi.fn();
  const answer = session.sendPersonal('chat', 'hi', memory, () => {}, { desktop: profile, ask: decide, progress, computerLost: lost, ...turn });
  answer.catch(() => {});
  return { ...codex, session, answer, decide, progress, lost, started: () => vi.waitFor(() => expect(codex.sent('turn/start')).toHaveLength(1)) };
}

it('opens a chat with the runtime under its own file profile, and questions go to the person only', async () => {
  const { sent, started, finish, answer } = await chat();
  await started();
  const { params } = sent('thread/start')[0]!;
  expect(params.sandbox).toBeUndefined();
  expect(params).toMatchObject({ approvalsReviewer: 'user', approvalPolicy: { granular: { mcp_elicitations: true, sandbox_approval: false, rules: false, request_permissions: false, skill_approval: false } },
    config: { default_permissions: 'flow-chat', permissions: { 'flow-chat': { filesystem: profile.rules } }, 'features.plugins': false, 'features.computer_use': false,
      'features.shell_tool': false, 'features.unified_exec': false, web_search: 'disabled' } });
  finish();
  expect(await answer).toBe('done');
});

it.each([
  ['a runtime from a plugin', { servers: [{ ...runtime, pluginId: 'unified-computer-use@openai-bundled' }] }],
  ['a remote runtime', { servers: [{ ...runtime, environmentId: 'cloud' }] }],
  ['another server that works with apps', { servers: [runtime, { ...runtime, name: 'computer-use' }] }],
  ['another profile of files', { opened: { activePermissionProfile: { id: 'other' } } }],
  ['a policy that never asks', { opened: { approvalPolicy: 'never' } }],
  ['a model that answers for the person', { opened: { approvalsReviewer: 'auto_review' } }],
  ['a thread that may write', { opened: { sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } } }],
])('sends nothing to a thread with %s', async (_, options) => {
  const { answer, sent } = await chat(options);
  await expect(answer).rejects.toMatchObject({ code: expect.stringMatching(/unauthorized|failed/) });
  expect(sent('turn/start')).toEqual([]);
  expect(sent('thread/unsubscribe')).toHaveLength(1);
});

it('answers without Computer Use when its runtime does not start, and says so', async () => {
  const { answer, started, finish, lost } = await chat({ servers: [{ ...runtime, runtimeStatus: 'failed', tools: {} }] });
  await started();
  finish('no tools');
  expect(await answer).toBe('no tools');
  expect(lost).toHaveBeenCalledTimes(1);
});

it('passes a call in an app to the core with what the agent says it is for, and tells the runtime when the turn is over', async () => {
  const { started, push, ask, decide, sent, finish, answer } = await chat();
  await started();
  push('item/started', { turnId: 'turn', item: { type: 'mcpToolCall', id: 'call', server: 'cua_repl', tool: 'js', arguments: { code: 'secret code', title: 'Читаю  письма\u202e' } } });
  expect(await ask(question())).toMatchObject({ result: { action: 'accept', content: null, _meta: null } });
  expect(decide).toHaveBeenCalledExactlyOnceWith({ app: 'com.apple.mail', name: 'Mail', call: 'click', purpose: 'Читаю письма' }, expect.any(AbortSignal));
  decide.mockResolvedValueOnce(false);
  expect(await ask(question({}, { tool_name: 'get_app_state', tool_params_display: undefined }))).toMatchObject({ result: { action: 'decline' } });
  expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'com.apple.mail', call: 'get_app_state' }), expect.anything());
  expect(sent('mcpServer/tool/call')).toEqual([]);
  finish();
  await answer;
  expect(sent('mcpServer/tool/call').map(call => call.params)).toEqual([{ threadId: 'thread', server: 'cua_repl', tool: 'turn_ended',
    arguments: { hook_event_name: 'Stop', session_id: 'thread', turn_id: 'turn' } }]);
});

it('asks the person about a call that came in one piece with the start of the turn', async () => {
  const { answers, decide, finish, answer } = await chat({ first: [
    { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: { type: 'mcpToolCall', id: 'call', server: 'cua_repl', tool: 'js', arguments: { title: 'Читаю письма' } } } },
    { id: 7, method: 'mcpServer/elicitation/request', params: question() },
    { id: 8, method: 'mcpServer/elicitation/request', params: question({ turnId: 'other' }) },
  ] });
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  expect(answers.find(reply => reply.id === 7)).toMatchObject({ result: { action: 'accept' } });
  expect(answers.find(reply => reply.id === 8)).toMatchObject({ result: { action: 'decline' } });
  expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: 'Читаю письма' }), expect.anything());
  finish();
  await answer;
});

it('does not end a turn of the runtime that was never let into an app', async () => {
  const { started, ask, decide, sent, finish, answer } = await chat();
  await started();
  decide.mockResolvedValueOnce(false);
  await ask(question());
  finish();
  await answer;
  expect(sent('mcpServer/tool/call')).toEqual([]);
});

it.each([
  ['another server', question({ serverName: 'flow' })],
  ['a form to fill in', question({ requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } })],
  ['a link to open', question({ mode: 'url' })],
  ['another connector', question({}, { connector_id: 'mail' })],
  ['a tool Flow does not know', question({}, { tool_name: 'start_audio_recording', tool_params: {} })],
  ['more than the app', question({}, { tool_params: { app: 'com.apple.mail', path: '/' } })],
  ['no app', question({}, { tool_params: { app: 'Mail; rm' } })],
])('refuses a question of %s without asking anybody', async (_, params) => {
  const { started, ask, decide } = await chat();
  await started();
  expect(await ask(params)).toMatchObject({ error: { code: -32601 } });
  expect(decide).not.toHaveBeenCalled();
});

it('declines a question of another turn, after the turn and in a chat without Computer Use', async () => {
  const first = await chat();
  await first.started();
  expect(await first.ask(question({ turnId: 'earlier' }))).toMatchObject({ result: { action: 'decline' } });
  expect(await first.ask(question({ threadId: 'other' }))).toMatchObject({ result: { action: 'decline' } });
  first.finish();
  await first.answer;
  expect(await first.ask(question())).toMatchObject({ result: { action: 'decline' } });
  expect(first.decide).not.toHaveBeenCalled();
  const plain = await chat({ servers: [] }, {}, { desktop: undefined });
  await plain.started();
  expect(plain.sent('thread/start')[0]!.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only' });
  expect(await plain.ask(question())).toMatchObject({ result: { action: 'decline' } });
  expect(plain.decide).not.toHaveBeenCalled();
});

it('withdraws a waiting question when the person stops the answer', async () => {
  const { started, raw, answers, decide, session, answer, push } = await chat();
  await started();
  let over!: AbortSignal, reply!: (allowed: boolean) => void;
  decide.mockImplementationOnce((_, signal) => { over = signal; return new Promise(done => { reply = done; }); });
  raw({ id: 7, method: 'mcpServer/elicitation/request', params: question() });
  await vi.waitFor(() => expect(decide).toHaveBeenCalled());
  const stopping = session.cancel('chat');
  await vi.waitFor(() => { push('turn/completed', { turn: { id: 'turn', status: 'interrupted' } }); });
  await stopping;
  await expect(answer).rejects.toMatchObject({ code: 'interrupted' });
  expect(over.aborted).toBe(true);
  // Even a yes that comes now changes nothing.
  reply(true);
  await vi.waitFor(() => expect(answers.find(item => item.id === 7)).toMatchObject({ result: { action: 'decline' } }));
});

it('shows the message being written and the tool in use', async () => {
  const { started, push, progress, finish, answer } = await chat();
  await started();
  const item = { type: 'mcpToolCall', id: 'a', server: 'flow', tool: 'memory_search', arguments: { query: 'private words' } };
  push('item/started', { turnId: 'turn', item });
  push('item/started', { turnId: 'turn', item: { ...item, id: 'b', server: 'cua_repl', tool: 'js', arguments: { title: 'Открываю Почту' } } });
  push('item/completed', { turnId: 'turn', item: { ...item, id: 'b', server: 'cua_repl', tool: 'js', result: { content: [] } } });
  push('item/completed', { turnId: 'turn', item });
  push('item/agentMessage/delta', { turnId: 'turn', itemId: 'm1', delta: 'Чи' });
  push('item/agentMessage/delta', { turnId: 'turn', itemId: 'm1', delta: 'таю' });
  push('item/agentMessage/delta', { turnId: 'earlier', itemId: 'm1', delta: 'чужое' });
  push('item/agentMessage/delta', { turnId: 'turn', itemId: 'm2', delta: 'Готово' });
  expect(progress.mock.calls.map(([change]) => change)).toEqual([{ step: { server: 'flow', tool: 'memory_search' } },
    { step: { server: 'cua_repl', tool: 'js', title: 'Открываю Почту' } }, { step: { server: 'flow', tool: 'memory_search' } }, { step: null },
    { text: 'Чи' }, { text: 'Читаю' }, { text: 'Готово' }]);
  expect(JSON.stringify(progress.mock.calls)).not.toContain('private words');
  finish();
  await answer;
});

it('ends a silent turn, but not while the person decides or Codex still works', async () => {
  vi.useFakeTimers();
  const { push, raw, decide, answer, sent, answers } = await chat({}, { idleTimeout: 1000, turnTimeout: 60_000 });
  await vi.advanceTimersByTimeAsync(10);
  expect(sent('turn/start')).toHaveLength(1);
  // Notifications this client does not read are signs of life too.
  for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(900); push('item/reasoning/summaryTextDelta', { delta: 'x' }); }
  let reply!: (allowed: boolean) => void;
  decide.mockImplementationOnce(() => new Promise(done => { reply = done; }));
  raw({ id: 7, method: 'mcpServer/elicitation/request', params: question() });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(decide).toHaveBeenCalled();
  reply(true);
  await vi.advanceTimersByTimeAsync(900);
  expect(answers.find(item => item.id === 7)).toMatchObject({ result: { action: 'accept' } });
  expect(sent('turn/interrupt')).toEqual([]);
  await vi.advanceTimersByTimeAsync(200);
  await expect(answer).rejects.toMatchObject({ code: 'timeout' });
  expect(sent('turn/interrupt')).toHaveLength(1);
});

it('reads one window of Apple Mail and lets that thread into no other app', async () => {
  const codex = server();
  const session = new CodexSession(codex.transport, { cwd, home: cwd, version: 'test' });
  sessions.push(session);
  await session.initialize();
  const guard = vi.fn(async () => { expect(await codex.ask(question({ turnId: null }, { tool_name: 'get_app_state' }))).toMatchObject({ result: { action: 'decline' } }); });
  await session.appView(profile, 'com.apple.mail', guard);
  expect(guard).toHaveBeenCalledOnce();
  expect(codex.sent('turn/start')).toEqual([]);
  expect(codex.sent('mcpServer/tool/call').map(call => call.params.tool)).toEqual(['js', 'turn_ended']);
});

it.each(['com.apple.mail', 'com.apple.iCal'])('answers only the fixed look at %s while Flow reads it', async app => {
  const codex = server();
  const send = codex.transport.send;
  const replies: unknown[] = [];
  codex.transport.send = raw => {
    const { method, params, id } = raw as Request;
    if (method !== 'mcpServer/tool/call' || params.tool !== 'js') { send(raw); return; }
    void (async () => {
      for (const [change, meta] of [[{}, { tool_name: 'get_app_state', tool_params: { app } }], [{}, { tool_params: { app } }], [{}, { tool_name: 'get_app_state', tool_params: { app: 'com.apple.finder' } }]] as const)
        replies.push((await codex.ask(question({ turnId: null, ...change }, meta))).result);
      codex.raw({ id, result: { content: [{ type: 'text', text: 'window' }] } });
    })();
  };
  const session = new CodexSession(codex.transport, { cwd, home: cwd, version: 'test' });
  sessions.push(session);
  await session.initialize();
  expect(await session.appView(profile, app, async () => {})).toEqual({ threadId: 'thread', text: ['window'] });
  expect(codex.sent('mcpServer/tool/call').find(call => call.params.tool === 'js')).toBeUndefined();
  expect(replies).toMatchObject([{ action: 'accept' }, { action: 'decline' }, { action: 'decline' }]);
});

it('checks the start of the runtime without a turn or a call', async () => {
  for (const [servers, ready] of [[[runtime], true], [[{ ...runtime, runtimeStatus: 'failed' }], false], [[], false], [[runtime, { ...runtime, name: 'other' }], false]] as const) {
    const codex = server({ servers: [...servers] });
    const session = new CodexSession(codex.transport, { cwd, home: cwd, version: 'test' });
    sessions.push(session);
    await session.initialize();
    expect(await session.computerReady(profile).then(() => true, () => false)).toBe(ready);
    expect(codex.sent('mcpServer/tool/call')).toEqual([]);
    expect(codex.sent('turn/start')).toEqual([]);
    expect(codex.sent('thread/unsubscribe')).toHaveLength(1);
  }
});

it('reads a question of the runtime and shows a name on one line', () => {
  expect(readComputerPrompt({ id: 1, method: 'mcpServer/elicitation/request', params: question({}, { tool_params_display: [{ name: 'app', value: ' Mail\n\u202egnp ' }] }) }))
    .toEqual({ threadId: 'thread', turnId: 'turn', ask: { app: 'com.apple.mail', name: 'Mail gnp', call: 'click' } });
  expect(readComputerPrompt({ id: 1, method: 'item/commandExecution/requestApproval', params: question() })).toBeUndefined();
});
