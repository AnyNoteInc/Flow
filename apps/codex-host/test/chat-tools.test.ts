import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostMessage, HostRequest } from '@flow/shared';
import type { Transport } from '@flow/codex-client';
import { createHost } from '../src/host.js';

// S8-07, S8-08: the person's one chat with tools. Every app-server is scripted with the messages of the pinned Codex and
// of the runtime of the ChatGPT app; nothing is started and no application is touched.
const bundle = '/Applications/ChatGPT.app';
type Params = Record<string, unknown> & { config?: Record<string, unknown> };
interface Call { server: number; id: number; method: string; params: Params }
type Send = Omit<Extract<HostRequest, { method: 'send' }>, 'id' | 'method' | 'session'>;
const memory = { enabled: true, disableOnExternalContext: true, minimumRemaining: 30 };
const question = (tool = 'get_app_state') => ({ turnId: 'turn', serverName: 'cua_repl', mode: 'form', message: 'Allow?', requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', tool_name: tool, tool_params: { app: 'com.apple.mail' }, tool_params_display: [{ name: 'app', value: 'Почта' }] } });

let clean = async () => {};
afterEach(async () => { await clean(); });
async function setup(runtimeStatus = 'connected') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-chat-tools-'));
  const home = join(root, 'state/codex'), cwd = join(root, 'workspace/chat');
  for (const folder of [home, cwd]) await mkdir(folder, { recursive: true });
  const calls: Call[] = [], posted: HostMessage[] = [], replies: { id: number; result?: { action?: string } }[] = [];
  const servers: { receive: (raw: unknown) => void; closed: boolean }[] = [];
  /** What the agent does in a turn; ends the turn itself unless told otherwise. */
  const script: { turn: (agent: ReturnType<typeof api>) => Promise<void> } = { turn: async () => {} };
  const api = (server: number, thread: string) => ({
    note: (method: string, params: object) => servers[server]!.receive({ method, params: { threadId: thread, ...params } }),
    async ask(tool?: string) {
      const id = 1000 + replies.length;
      servers[server]!.receive({ id, method: 'mcpServer/elicitation/request', params: { threadId: thread, ...question(tool) } });
      await vi.waitFor(() => expect(replies.some(reply => reply.id === id)).toBe(true));
      return replies.find(reply => reply.id === id)!.result?.action;
    },
  });
  function transport(computer: boolean): Transport {
    const server = servers.push({ receive: () => {}, closed: false }) - 1;
    const state = servers[server]!;
    return {
      start(listener) { state.receive = listener; },
      send(raw) {
        const { id, method, params = {}, ...reply } = raw as Call & { result?: object };
        if (!method) { replies.push({ id, ...reply }); return; }
        calls.push({ server, id, method, params });
        const respond = (result: object) => queueMicrotask(() => state.receive({ id, result }));
        if (method === 'initialize') return respond({ userAgent: 'flow/test (scripted)', codexHome: home });
        if (method === 'account/read') return respond({ account: { type: 'chatgpt', planType: 'plus' }, userId: 'person' });
        if (method === 'thread/start' || method === 'thread/resume') {
          const active = params.config?.default_permissions;
          return respond({ thread: { id: params.threadId ?? 'codex-thread' }, model: 'model', cwd: params.cwd, sandbox: { type: 'readOnly', networkAccess: false },
            approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user', ...(active ? { activePermissionProfile: { id: active } } : {}) });
        }
        if (method === 'mcpServerStatus/list') return respond({ data: computer ? [{ name: 'cua_repl', runtimeStatus, tools: { js: {} } }] : [] });
        if (method === 'thread/memory/read') return respond({ summary: null });
        if (method === 'thread/unsubscribe') return respond({ status: 'unsubscribed' });
        if (method === 'mcpServer/tool/call') return respond({ content: [] });
        if (method === 'turn/interrupt') {
          respond({});
          state.receive({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn', status: 'interrupted' } } });
          return;
        }
        if (method !== 'turn/start') return respond({});
        respond({ turn: { id: 'turn', status: 'inProgress' } });
        const thread = String(params.threadId), agent = api(server, thread);
        setTimeout(() => void script.turn(agent).then(() => {
          agent.note('item/completed', { turnId: 'turn', item: { type: 'agentMessage', text: 'Готово', phase: 'final_answer' } });
          agent.note('turn/completed', { turn: { id: 'turn', status: 'completed' } });
        }), 5);
      },
      async close() { state.closed = true; },
    };
  }
  const live = vi.fn((_runs: boolean, _lease?: unknown, computer?: string) => transport(!!computer));
  let key = 'a'.repeat(64);
  const host = createHost({ home, cwd, version: 'test', live, transport: () => transport(false), post(message) {
    posted.push(message);
    if (message.type === 'bindTools') void host.handle({ id: message.id, method: 'grantTools', threadId: message.threadId,
      lease: { session: message.session, threadId: message.threadId, grantToken: key, endpoint: { port: 3000, token: 'b'.repeat(64) } } });
  } });
  clean = async () => { await host.close(); await rm(root, { recursive: true, force: true }); };
  await host.handle({ id: 'status', method: 'status' });
  const account = posted.findLast(message => message.type === 'account');
  if (account?.type !== 'account') throw new Error('No account');
  const { session } = account;
  const answer = (id: string) => posted.findLast(message => 'id' in message && message.id === id && (message.type === 'answer' || message.type === 'fault'));
  let sent = 0;
  async function send(request: Partial<Send> = {}) {
    const id = 'm' + ++sent;
    await host.handle({ id, method: 'send', session, threadId: 'main', text: 'Разбери почту',
      purpose: 'personal', tools: true, memory, computer: bundle, ...request });
    return answer(id);
  }
  const opened = () => calls.filter(call => call.method === 'thread/start' || call.method === 'thread/resume');
  return { host, live, calls, posted, servers, script, send, opened, answer, cwd, newKey: () => { key = randomUUID().replaceAll('-', '').repeat(2); } };
}

it('gives the chat a process of its own with its lease and the runtime, and the rules for both', async () => {
  const { live, send, opened, cwd } = await setup();
  expect(await send()).toMatchObject({ type: 'answer', text: 'Готово' });
  expect(live).toHaveBeenCalledExactlyOnceWith(false, expect.objectContaining({ grantToken: 'a'.repeat(64) }), bundle);
  const [{ params }] = opened() as [Call];
  expect(params).toMatchObject({ cwd, approvalsReviewer: 'user', config: { default_permissions: 'flow-chat', 'features.shell_tool': false } });
  expect(String(params.developerInstructions)).toMatch(/confirm_action[\s\S]*это решение человека/);
  // Without a verified application the chat works on, and says where to look.
  const other = await setup();
  await other.send({ computer: undefined });
  expect(other.live).toHaveBeenCalledExactlyOnceWith(false, expect.anything(), undefined);
  expect(other.opened()[0]!.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
  expect(String(other.opened()[0]!.params.developerInstructions)).toContain('сейчас недоступна');
});

it('keeps the process between messages and takes the same Codex thread on when rights or the runtime change', async () => {
  const { live, send, opened, servers, newKey } = await setup();
  await send();
  await send({ resume: 'codex-thread' });
  expect(live).toHaveBeenCalledTimes(1);
  expect(opened()).toHaveLength(1);
  newKey();
  await send({ resume: 'codex-thread' });
  expect(live).toHaveBeenCalledTimes(2);
  expect(opened().at(-1)).toMatchObject({ method: 'thread/resume', params: { threadId: 'codex-thread' } });
  await send({ resume: 'codex-thread', computer: undefined });
  expect(live).toHaveBeenCalledTimes(3);
  expect(opened().at(-1)).toMatchObject({ method: 'thread/resume', params: { sandbox: 'read-only', approvalPolicy: 'never' } });
  // The chat process of the account and the last one of the conversation.
  expect(servers.map(server => server.closed)).toEqual([false, true, true, false]);
});

it('lets the core decide about each call in an app, once and by its nonce', async () => {
  const { host, send, script, posted } = await setup();
  const answers: unknown[] = [];
  script.turn = async agent => { answers.push(await agent.ask(), await agent.ask('click')); };
  const working = send();
  const asked = async (index: number) => {
    await vi.waitFor(() => expect(posted.filter(message => message.type === 'askComputer')).toHaveLength(index + 1));
    const message = posted.filter(item => item.type === 'askComputer')[index];
    if (message?.type !== 'askComputer') throw new Error('No question');
    return message;
  };
  const first = await asked(0);
  expect(first).toMatchObject({ id: 'm1', ask: { app: 'com.apple.mail', name: 'Почта', call: 'get_app_state' } });
  // An answer to another question or another message changes nothing.
  await host.handle({ id: 'm1', method: 'computerDecided', nonce: randomUUID(), allowed: true });
  await host.handle({ id: 'other', method: 'computerDecided', nonce: first.nonce, allowed: true });
  expect(answers).toEqual([]);
  await host.handle({ id: 'm1', method: 'computerDecided', nonce: first.nonce, allowed: true });
  const second = await asked(1);
  expect(second.nonce).not.toBe(first.nonce);
  await host.handle({ id: 'm1', method: 'computerDecided', nonce: second.nonce, allowed: false });
  await host.handle({ id: 'm1', method: 'computerDecided', nonce: second.nonce, allowed: true });
  expect(await working).toMatchObject({ type: 'answer' });
  expect(answers).toEqual(['accept', 'decline']);
});

it('withdraws the question when the person stops the answer or Flow closes', async () => {
  for (const stop of ['cancel', 'shutdown'] as const) {
    const { host, send, script, posted } = await setup();
    script.turn = async agent => { await agent.ask(); };
    const working = send();
    await vi.waitFor(() => expect(posted.some(message => message.type === 'askComputer')).toBe(true));
    await host.handle(stop === 'cancel' ? { id: 'stop', method: 'cancel', threadId: 'main' } : { id: 'stop', method: 'shutdown' });
    if (stop === 'cancel') {
      expect(await working).toMatchObject({ type: 'fault', code: 'interrupted' });
      const asked = posted.find(message => message.type === 'askComputer');
      expect(posted).toContainEqual({ type: 'askOver', id: 'm1', nonce: asked?.type === 'askComputer' && asked.nonce });
    }
    await clean();
    clean = async () => {};
  }
});

it('tells what the agent writes and does, not more often than five times a second and not after the answer', async () => {
  const { send, script, posted } = await setup();
  script.turn = async agent => {
    agent.note('item/started', { turnId: 'turn', item: { type: 'mcpToolCall', id: 'a', server: 'cua_repl', tool: 'js', arguments: { title: 'Открываю Почту' } } });
    for (const delta of 'Читаю письма') agent.note('item/agentMessage/delta', { turnId: 'turn', itemId: 'm', delta });
    await new Promise(resolve => setTimeout(resolve, 260));
    agent.note('item/agentMessage/delta', { turnId: 'turn', itemId: 'last', delta: 'Готово' });
  };
  await send();
  await new Promise(resolve => setTimeout(resolve, 260));
  expect(posted.filter(message => message.type === 'progress')).toEqual([{ type: 'progress', id: 'm1', text: 'Читаю письма',
    step: { server: 'cua_repl', tool: 'js', title: 'Открываю Почту' } }]);
});

it.each([
  ['a chat without tools', { tools: undefined }],
  ['the helper of a process', { purpose: 'assistant' as const, focus: { id: 'daily-mail', version: { revision: 1, digest: 'c'.repeat(64) } } }],
  ['a session in a branch', { tools: undefined, purpose: undefined, code: { branch: randomUUID(), repository: randomUUID(), workspace: 'workspace' as const, name: 'fix', closed: [] } }],
])('never gives Computer Use to %s', async (_, request) => {
  const { send, live, calls } = await setup();
  expect(await send(request as Partial<Send>)).toMatchObject({ type: 'fault' });
  expect(live).not.toHaveBeenCalled();
  expect(calls.some(call => call.method === 'turn/start')).toBe(false);
});

it('checks that the runtime starts in a process that ends at once', async () => {
  for (const [status, ready] of [['connected', true], ['failed', false]] as const) {
    const { host, posted, calls, servers } = await setup(status);
    await host.handle({ id: 'c', method: 'computerStatus', computer: bundle });
    expect(posted.at(-1)).toEqual({ type: 'computer', id: 'c', ready });
    expect(calls.some(call => call.method === 'turn/start' || call.method === 'mcpServer/tool/call')).toBe(false);
    expect(servers.at(-1)!.closed).toBe(true);
    await clean();
    clean = async () => {};
  }
});
