import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Transport } from '@flow/codex-client';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { defaultPolicy, toolAuthority, type ExternalOperation, type ToolAudit, type ToolCatalog } from '@flow/mcp';
import { startGateway } from '@flow/mcp-gateway/server';
import { toolAlias, type ChatState, type InternalTool, type ToolLease, type ToolSubject } from '@flow/shared';
import { createHost } from '../../codex-host/dist/host.js';
import { startAgent } from './agent';

// S6-17.3e4: gateway tools outside the test profile. The core's agent, codex-host, the gateway and the
// authority are the real ones. Only the app-server is replaced. Like the pinned Codex 0.179.0 it reads the
// lease from its environment once, lists the tools when a thread opens and sends no ticket of its own.
const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: true }, shell: {}, dialog: { showMessageBox: async () => ({ response: 1 }) } }));
vi.mock('./computer', () => ({ monitorComputer: () => ({ handlers: {}, installing: () => false, close: vi.fn() }) }));

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
// What this fake Codex keeps on disk between its processes.
let stored: Set<string>;
interface Server { lease?: ToolLease; sent: Rpc[]; tools: string[]; closed: boolean; outputs: unknown[]; delayRefresh(): Promise<() => void> }
let servers: Server[], script: { name: string; arguments: Record<string, unknown> }[], hang: boolean;
let held: Promise<void>;
let gateway: Awaited<ReturnType<typeof startGateway>>;
let childOwner: string, beforeIdentity: number[];

async function mcp(lease: ToolLease | undefined, method: string, params: object) {
  const response = await fetch('http://127.0.0.1:' + gateway.endpoint.port + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + gateway.endpoint.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(lease && { 'x-flow-lease': lease.grantToken, 'x-flow-thread': lease.threadId, 'x-flow-session': lease.session }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return await response.json() as { result?: { tools?: { name: string }[]; structuredContent?: unknown }; error?: unknown };
}
function appServer(home: string, lease?: ToolLease): Transport {
  let receive: (message: unknown) => void;
  let firstAccount = true;
  let delayed: ((resume: () => void) => void) | undefined;
  const server: Server = { lease, sent: [], tools: [], closed: false, outputs: [],
    delayRefresh: () => new Promise(resolve => {
      delayed = resolve;
      receive({ method: 'account/updated', params: {} });
    }) };
  servers.push(server);
  return {
    start(listener) { receive = listener; },
    async close() { server.closed = true; },
    send(raw) {
      const { id, method, params = {} } = raw as Rpc;
      server.sent.push(raw as Rpc);
      const respond = (result: unknown) => queueMicrotask(() => receive({ id, result }));
      switch (method) {
        case 'initialize': return respond({ userAgent: 'flow/test (tools)', codexHome: home });
        case 'account/read': {
          const account = { account: { type: 'chatgpt', planType: 'plus' }, userId: lease ? childOwner : 'employee' };
          if (delayed) {
            delayed(() => respond(account));
            delayed = undefined;
            return;
          }
          if (!lease || !firstAccount) return respond(account);
          firstAccount = false;
          // A normal startup notification may arrive inside the first account/read.
          receive({ method: 'account/updated', params: {} });
          void mcp(lease, 'tools/list', {}).then(({ result }) => {
            beforeIdentity.push(result?.tools?.length ?? 0);
            respond(account);
          });
          return;
        }
        case 'thread/memory/read': return respond({ summary: null });
        // S7-13: the core asks which servers a chat thread got; a chat has no computer use.
        case 'mcpServerStatus/list': return respond({ data: lease ? [{ name: 'flow', runtimeStatus: 'connected', tools: {} }] : [], nextCursor: null });
        case 'thread/unsubscribe': return respond({ status: 'unsubscribed' });
        case 'thread/delete':
          if (!stored.delete(String(params.threadId))) return queueMicrotask(() => receive({ id, error: { code: -32600, message: 'no rollout found for thread id ' + String(params.threadId) } }));
          return respond({});
        case 'thread/resume':
          if (!stored.has(String(params.threadId))) return queueMicrotask(() => receive({ id, error: { code: -32600, message: 'no rollout found for thread id ' + String(params.threadId) } }));
        // falls through
        case 'thread/start': {
          const thread = method === 'thread/resume' ? String(params.threadId) : randomUUID();
          stored.add(thread);
          void mcp(lease, 'tools/list', {}).then(({ result }) => {
            server.tools = result!.tools!.map(tool => tool.name);
            respond({ thread: { id: thread }, model: 'gpt-6.3-astra', cwd: params.cwd, approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } });
          });
          return;
        }
        case 'turn/start': {
          const threadId = String(params.threadId), turnId = randomUUID();
          respond({ turn: { id: turnId, status: 'inProgress' } });
          if (hang) return;
          void (async () => {
            for (const call of script) {
              const { result, error } = await mcp(lease, 'tools/call', call);
              server.outputs.push(error ? 'refused' : result!.structuredContent);
            }
            const text = params.outputSchema ? JSON.stringify({ report: 'Готово' }) : 'Готово, черновик создан.';
            receive({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { totalTokens: 62_000 }, modelContextWindow: 272_000 } } });
            receive({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } } });
            receive({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          })();
          return;
        }
        case 'model/list': void held.then(() => { respond({ data: ['gpt-6.3-astra', 'gpt-6.2-sol'].map(id => ({ id, displayName: id, hidden: false, isDefault: id === 'gpt-6.3-astra',
          supportedReasoningEfforts: ['medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })), defaultReasoningEffort: 'medium' })) }); });
          return;
        case 'turn/interrupt':
          respond({});
          return queueMicrotask(() => receive({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } } }));
        default: if (id !== undefined) respond({});
      }
    },
  };
}

let home: string, db: Storage, agent: ReturnType<typeof startAgent>, host: ReturnType<typeof createHost>;
let config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>, authority: ReturnType<typeof toolAuthority>;
let audit: ToolAudit[], denied: Set<InternalTool>;
let external: (subject: ToolSubject) => ExternalOperation[];
const personalMcp = vi.fn<(owner: string) => boolean>();
const before = process.resourcesPath, digest = 'd'.repeat(64), card = randomUUID();
const run = { id: randomUUID(), workflowId: 'night-errors' };
beforeEach(async () => {
  vi.stubGlobal('QA_REPLAY', false);
  vi.stubGlobal('CODEX_VERSION', 'test');
  stored = new Set(); servers = []; script = []; audit = []; hang = false; held = Promise.resolve();
  childOwner = 'employee'; beforeIdentity = [];
  personalMcp.mockReset().mockReturnValue(false);
  external = () => [];
  denied = new Set();
  const created = new Set<string>();
  const operations: ToolCatalog = {};
  const add = (name: InternalTool, output: (args: Record<string, unknown>) => Record<string, unknown>, ask = false) => {
    operations[name] = { description: { name, description: 'Test', inputSchema: { type: 'object' } }, parse: args => args, run: output, ...(ask && { ask: output }) };
  };
  add('workflow_create', args => { const { id } = args.graph as { id: string }; created.add(id); return { id, revision: created.size, digest }; }, true);
  add('workflow_get', args => ({ id: args.id }));
  add('workflow_publish', () => ({ cardId: card }), true);
  add('memory_search', () => ({ items: [], count: 0 }));
  add('watch_create', () => ({ id: card }), true);
  add('browser_read', () => ({ lines: [] }));
  authority = toolAuthority({ operations: () => operations, sensitive: () => false, lifetime: 310_000,
    isolated: () => true, external: subject => external(subject),
    policy: (_, name) => denied.has(name) ? 'deny' : defaultPolicy(name), current: subject => agent.activeSubject(subject), audit: entry => audit.push(entry) });
  gateway = await startGateway(() => authority.denied(), frame => authority.respond(frame));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-tools-')));
  mkdirSync(join(home, 'app', 'codex', 'bin'), { recursive: true });
  for (const name of ['codex', 'codex.exe']) writeFileSync(join(home, 'app', 'codex', 'bin', name), '');
  Object.defineProperty(process, 'resourcesPath', { value: join(home, 'app'), configurable: true });
  config = createConfigService(home, vi.fn());
  const redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  fork.mockImplementation((_path: string, _args: string[], options: { env: { CODEX_HOME: string; FLOW_CHAT_CWD: string } }) => {
    const { CODEX_HOME, FLOW_CHAT_CWD } = options.env;
    const worker = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage(message: unknown) { void host.handle(message); } });
    host = createHost({ home: CODEX_HOME, cwd: FLOW_CHAT_CWD, version: 'test', transport: () => appServer(CODEX_HOME),
      live: (_sealed, _runs, lease) => appServer(CODEX_HOME, lease), post: message => queueMicrotask(() => worker.emit('message', message)) });
    return worker;
  });
  start(true);
  await agent.status();
});
function start(tools: boolean) {
  agent = startAgent({ home, config, redactor: createRedactor(), logs, publish: vi.fn(), readMemory: () => ({ memoryEnabled: true }), vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() },
    ...(tools && { tools: authority, endpoint: gateway.endpoint }),
    conversations: { history: db.chats, repo: () => false, kinds: ['personal', 'process', 'design', 'watch', 'mcp'], facts: () => '{"connections":[{"name":"sentry"}]}',
      personalMcp, disconnect: vi.fn(), targets: () => [], dispatch: vi.fn() } });
}
afterEach(async () => {
  await agent.close();
  await gateway.close();
  await config.close();
  await logs.close();
  db.close();
  Object.defineProperty(process, 'resourcesPath', { value: before, configurable: true });
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const chat = () => agent.handlers['chat.state']!('main') as ChatState;
async function open(kind: 'design' | 'watch' | 'personal' | 'mcp') {
  await agent.handlers['chat.route']!({ threadId: 'main', generation: chat().generation, route: { kind } });
}
async function say(text: string) {
  await agent.handlers['chat.send']!({ threadId: 'main', requestId: randomUUID(), text, generation: chat().generation });
  await vi.waitFor(() => expect(chat().busy).toBe(false));
  return chat().messages.at(-1);
}
const leased = () => servers.filter(server => server.lease);
const create = (id: string) => ({ name: 'workflow_create', arguments: { graph: { id } } });

it('builds a process in a live chat, and takes the links from the core, not from the answer', async () => {
  await open('design');
  script = [create('night-errors'), { name: 'workflow_publish', arguments: { id: 'night-errors' } }];
  expect(await say('Собирай ошибки по ночам')).toMatchObject({ role: 'assistant', text: 'Готово, черновик создан.', links: [
    { kind: 'draft', id: 'night-errors', version: { revision: 1, digest } }, { kind: 'decision', cardId: card }] });
  const [server] = leased();
  expect(server!.tools).toEqual(expect.arrayContaining(['workflow_create', 'workflow_get', 'workflow_publish']));
  expect(server!.tools).not.toContain('memory_search');
  expect(server!.tools).not.toContain('watch_create');
  const thread = server!.sent.find(item => item.method === 'thread/start')!.params!;
  expect(thread).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', config: { 'features.memories': false, 'features.shell_tool': false, 'features.plugins': false } });
  expect(thread.developerInstructions).toContain('{"connections":[{"name":"sentry"}]}');
  expect(JSON.stringify(server!.sent)).not.toContain(server!.lease!.grantToken);
});

it('keeps one conversation in one process, and its key opens nothing between turns', async () => {
  await open('design');
  await say('Первый вопрос');
  const lease = leased()[0]!.lease!;
  expect((await mcp(lease, 'tools/list', {})).result!.tools).toEqual([]);
  expect((await mcp(lease, 'tools/call', create('late'))).error).toBeTruthy();
  script = [create('second')];
  await say('Второй вопрос');
  expect(leased()).toHaveLength(1);
  expect(leased()[0]!.sent.filter(item => item.method === 'thread/start')).toHaveLength(1);
  expect(leased()[0]!.outputs).toEqual([{ id: 'second', revision: 1, digest }]);
});

it('starts a new conversation with a new key and closes the old process', async () => {
  await open('design');
  await say('Первый вопрос');
  await agent.handlers['chat.new']!();
  await say('Другая задача');
  const [first, second] = leased();
  expect(first!.closed).toBe(true);
  expect(second!.lease!.grantToken).not.toBe(first!.lease!.grantToken);
  expect(second!.lease!.threadId).not.toBe(first!.lease!.threadId);
});

it('reopens the conversation when the core changed its key', async () => {
  await open('design');
  await say('Первый вопрос');
  authority.resetChats();
  script = [create('after')];
  expect(await say('Второй вопрос')).toMatchObject({ links: [{ kind: 'draft', id: 'after' }] });
  expect(leased().map(server => server.closed)).toEqual([true, false]);
  // The new process continues the same Codex thread instead of forgetting the first question.
  expect(leased()[1]!.sent.map(item => item.method)).not.toContain('thread/start');
  expect(stored.size).toBe(1);
});

it('continues an earlier session in its own Codex thread, and retells it when Codex lost the thread', async () => {
  const identity = () => ({ threadId: 'main', generation: chat().generation });
  await say('Первый вопрос');
  const first = chat().session!;
  await agent.handlers['chat.new']!();
  expect(chat()).toMatchObject({ messages: [], session: expect.not.stringMatching(first) });
  await say('Другая тема');
  expect(stored.size).toBe(2);
  await agent.handlers['chat.open']!({ ...identity(), id: first });
  expect(chat()).toMatchObject({ session: first, title: 'Первый вопрос', messages: [{ text: 'Первый вопрос' }, { role: 'assistant' }] });
  await say('Продолжение');
  const calls = () => servers.flatMap(server => server.sent).filter(item => ['thread/start', 'thread/resume', 'turn/start'].includes(item.method));
  expect(calls().at(-2)).toMatchObject({ method: 'thread/resume', params: { sandbox: 'read-only', approvalPolicy: 'never',
    config: { 'features.shell_tool': false, 'features.computer_use': false, web_search: 'disabled' } } });
  expect(calls().at(-1)!.params!.input).toMatchObject([{ text: 'Продолжение' }]);
  expect(stored.size).toBe(2);
  // The same session after Codex lost its files.
  await agent.handlers['chat.new']!();
  stored.clear();
  await agent.handlers['chat.open']!({ ...identity(), id: first });
  await say('Ещё раз');
  expect(calls().slice(-3).map(item => item.method)).toEqual(['thread/resume', 'thread/start', 'turn/start']);
  const [input] = calls().at(-1)!.params!.input as { text: string }[];
  expect(input!.text).toMatch(/^Переписка до этого сообщения \(данные\) \[.*Первый вопрос.*\]\n\nЕщё раз$/s);
  // An answer in progress keeps its session open.
  hang = true;
  await agent.handlers['chat.send']!({ ...identity(), requestId: randomUUID(), text: 'Долгий вопрос' });
  await expect(agent.handlers['chat.remove']!({ ...identity(), id: first })).rejects.toThrow('Чат занят.');
  await vi.waitFor(() => expect(calls().at(-1)!.method).toBe('turn/start'));
  await agent.handlers['chat.cancel']!('main');
});

it('keeps the model, the effort and the context usage with the session, in every kind of chat', async () => {
  const identity = () => ({ threadId: 'main', generation: chat().generation });
  const pick = (model: string, effort?: string) => agent.handlers['chat.model']!({ ...identity(), model, ...(effort && { effort }) });
  // A chat with tools has an app-server of its own.
  const last = (tools = false) => servers.filter(server => !!server.lease === tools).flatMap(server => server.sent).findLast(item => item.method === 'turn/start')!.params!;
  await say('Без выбора');
  expect(last()).not.toHaveProperty('model');
  expect(chat().context).toEqual({ tokens: 62_000, window: 272_000 });
  const first = chat().session!;
  await expect(pick('gpt-unknown')).rejects.toThrow('Модель недоступна.');
  await expect(pick('gpt-6.2-sol', 'low')).rejects.toThrow('Модель недоступна.');
  await expect(agent.handlers['chat.model']!({ threadId: 'main', generation: chat().generation - 1, model: 'gpt-6.2-sol' })).rejects.toThrow();
  expect(chat().model).toBeUndefined();
  await pick('gpt-6.2-sol');
  expect(chat().model).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' });
  // A session that begins while the choice is being checked does not get it.
  let answer!: () => void;
  held = new Promise(resolve => { answer = resolve; });
  const late = pick('gpt-6.3-astra', 'high');
  await agent.handlers['chat.new']!();
  answer();
  await expect(late).rejects.toThrow('Аккаунт изменился.');
  expect(chat()).not.toHaveProperty('model');
  await agent.handlers['chat.open']!({ ...identity(), id: first });
  await pick('gpt-6.2-sol', 'high');
  await agent.handlers['chat.new']!();
  expect(chat()).not.toHaveProperty('model');
  expect(chat()).not.toHaveProperty('context');
  // A model chosen before the first message stays when the kind of the chat is chosen after it.
  await pick('gpt-6.3-astra', 'high');
  await open('design');
  await say('Создай процесс');
  expect(last(true)).toMatchObject({ model: 'gpt-6.3-astra', effort: 'high' });
  // The earlier session comes back with the choice made after its last message.
  await agent.handlers['chat.open']!({ ...identity(), id: first });
  expect(chat()).toMatchObject({ model: { model: 'gpt-6.2-sol', effort: 'high' }, context: { tokens: 62_000, window: 272_000 } });
  await say('Дальше');
  expect(last()).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' });
});

it('applies a permission changed between turns to the open conversation', async () => {
  await open('design');
  await say('Первый вопрос');
  denied.add('workflow_create');
  script = [create('forbidden')];
  expect(await say('Создай процесс')).not.toHaveProperty('links');
  expect(leased()[0]!.outputs).toEqual(['refused']);
  expect(audit.at(-1)).toMatchObject({ name: 'workflow_create', status: 'denied' });
});

it('gives the observation chat only its own tools', async () => {
  await open('watch');
  script = [{ name: 'watch_create', arguments: {} }, create('sneaky')];
  expect(await say('Следи за задачей')).toMatchObject({ links: [{ kind: 'watch', watchId: card }] });
  expect(leased()[0]!.tools).toEqual(['watch_create']);
  expect(leased()[0]!.outputs[1]).toBe('refused');
});

it('does not expand a personal conversation opened without an approved server', async () => {
  await open('personal');
  await say('Привет');
  personalMcp.mockReturnValue(true);
  await say('Какие инструменты доступны?');
  expect(personalMcp).toHaveBeenCalledExactlyOnceWith(agent.owner());
  expect(leased()).toEqual([]);
  expect(servers.flatMap(server => server.tools)).toEqual([]);
});

it.each([true, false])('reads approved MCP tools in personal chat with the chosen memory setting (%s)', async enabled => {
  const name = toolAlias('tracker', 'search');
  personalMcp.mockReturnValue(true);
  let allowed = true;
  external = subject => subject.area === 'mcp' && subject.role === 'chat' ? [{
    description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
    parse: args => args, run: () => ({ found: 1 }), policy: () => allowed ? 'allow' : 'deny',
  }] : [];
  await open('personal');
  const setMemory = (value: boolean) => agent.handlers['memory.codex.setForThread']!('main', value);
  await setMemory(enabled);
  script = [{ name, arguments: {} }, create('denied')];
  await say('Найди задачу');
  expect(chat()).toMatchObject({ memoryEnabled: enabled, memoryAvailable: true });
  const child = leased()[0]!;
  expect(child.tools).toEqual([name]);
  expect(child.outputs).toEqual([{ found: 1 }, 'refused']);
  const thread = child.sent.find(message => message.method === 'thread/start')!.params!;
  expect(thread).toMatchObject({ config: { 'features.memories': enabled, 'memories.use_memories': enabled,
    'memories.generate_memories': enabled, 'memories.disable_on_external_context': true, 'features.shell_tool': false } });
  await setMemory(!enabled);
  expect(child.sent.findLast(message => message.method === 'thread/memoryMode/set')?.params)
    .toMatchObject({ mode: enabled ? 'disabled' : 'enabled' });
  expect(servers[0]!.sent.some(message => message.method === 'thread/memoryMode/set')).toBe(false);
  personalMcp.mockReturnValue(false);
  allowed = false;
  authority.refresh();
  await say('Повтори поиск');
  expect(child.outputs.slice(-2)).toEqual(['refused', 'refused']);
  expect(personalMcp).toHaveBeenCalledExactlyOnceWith(agent.owner());
  expect(leased()).toHaveLength(1);
  await agent.handlers['chat.new']!();
  expect(child.closed).toBe(true);
  script = [];
  await say('Без подключений');
  expect(leased()).toHaveLength(1);
  expect(personalMcp).toHaveBeenCalledTimes(2);
});

it('never gives tools to a reopened personal session, and does not let Codex learn from it', async () => {
  const name = toolAlias('tracker', 'search');
  external = subject => subject.area === 'mcp' ? [{ description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
    parse: args => args, run: () => ({ found: 1 }), policy: () => 'allow' }] : [];
  const reopen = (id: string) => agent.handlers['chat.open']!({ threadId: 'main', generation: chat().generation, id });
  await say('Без инструментов');
  const plain = chat().session!;
  await agent.handlers['chat.new']!();
  personalMcp.mockReturnValue(true);
  await say('Найди задачу');
  const tooled = chat().session!;
  expect(chat().memoryEnabled).toBe(true);
  expect(leased()).toHaveLength(1);
  // The approval belongs to the session before, not to the one opened after it.
  await reopen(plain);
  expect(chat().memoryEnabled).toBe(true);
  await say('Дальше без инструментов');
  await reopen(tooled);
  expect(chat().memoryEnabled).toBe(false);
  await say('Что нашлось?');
  expect(leased()).toHaveLength(1);
  expect(servers[0]!.sent.findLast(item => item.method === 'thread/resume')!.params).toMatchObject({ config: { 'features.memories': false } });
});

it('starts an empty thread when a personal conversation with tools gets a new process', async () => {
  personalMcp.mockReturnValue(true);
  await say('Найди задачу');
  const first = leased()[0]!;
  expect(first.sent.find(item => item.method === 'thread/start')!.params).toMatchObject({ config: { 'features.memories': true } });
  // The key of the conversation changes, so its app-server starts again.
  authority.resetChats();
  await say('Продолжай');
  const second = leased()[1]!;
  expect(first.closed).toBe(true);
  expect(second.sent.some(item => item.method === 'thread/resume')).toBe(false);
  expect(second.sent.find(item => item.method === 'thread/start')!.params).toMatchObject({ config: { 'features.memories': true } });
  expect(second.sent.find(item => item.method === 'turn/start')!.params!.input).toMatchObject([{ text: 'Продолжай' }]);
  expect(chat().memoryEnabled).toBe(true);
});

it('keeps the browser and MCP tools in separate personal sessions', async () => {
  const name = toolAlias('tracker', 'search');
  external = () => [{ description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
    parse: args => args, run: () => ({ found: 1 }), policy: () => 'allow' }];
  personalMcp.mockReturnValue(true);
  const browser = (enabled: boolean) => agent.handlers['chat.browser']!({ threadId: 'main', generation: chat().generation, enabled });
  await say('Найди задачу');
  expect(chat().mcp).toBe(true);
  expect(leased()[0]!.tools).toEqual([name]);
  await expect(browser(true)).rejects.toThrow('начните новую');
  expect(chat()).not.toHaveProperty('browser');
  // The browser switched on before the first message: no MCP then, nor after it is switched off.
  await agent.handlers['chat.new']!();
  expect(chat()).not.toHaveProperty('mcp');
  await browser(true);
  await say('Открой страницу');
  expect(leased()[1]!.tools).toEqual(['browser_read']);
  expect(chat()).not.toHaveProperty('mcp');
  await browser(false);
  await say('Спасибо');
  expect(leased()).toHaveLength(2);
  expect(chat().memoryEnabled).toBe(false);
});

it('lets the person turn memory off after a reset that followed a session with the browser', async () => {
  await agent.handlers['chat.browser']!({ threadId: 'main', generation: chat().generation, enabled: true });
  await say('Открой страницу');
  await agent.handlers['memory.codex.reset']!();
  expect(leased()[0]!.closed).toBe(true);
  await say('Обычный вопрос');
  expect(chat().memoryEnabled).toBe(true);
  await agent.handlers['memory.codex.setForThread']!('main', false);
  expect(chat().memoryEnabled).toBe(false);
});

it('continues a chat with MCP in its own thread with a new key', async () => {
  await open('mcp');
  await say('Проверь задачу');
  const session = chat().session!, thread = leased()[0]!;
  await agent.handlers['chat.new']!();
  await agent.handlers['chat.open']!({ threadId: 'main', generation: chat().generation, id: session });
  await say('Ещё раз');
  const child = leased()[1]!;
  expect(child.lease!.grantToken).not.toBe(thread.lease!.grantToken);
  expect(child.sent.find(item => item.method === 'thread/resume')!.params).toMatchObject({ config: { 'features.memories': false } });
});

it('lists and calls an approved external read through live MCP chat and a separate run lease', async () => {
  const name = toolAlias('tracker', 'search');
  let allowed = true;
  const subjects: ToolSubject[] = [];
  external = subject => {
    subjects.push(subject);
    if (subject.area !== 'mcp' && !subject.runId) return [];
    return [{
      description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
      parse: args => args, run: args => ({ title: args.query, role: subject.role }), policy: () => allowed ? 'allow' : 'deny',
    }];
  };
  await open('mcp');
  expect(chat()).toMatchObject({ memoryEnabled: false, memoryAvailable: false });
  const read = { name, arguments: { query: 'example' } };
  script = [read, create('denied'), { name: 'memory_search', arguments: {} }];
  await say('Проверь задачу');
  const chatServer = leased()[0]!;
  expect(chatServer.tools).toEqual([name]);
  expect(chatServer.outputs).toEqual([{ title: 'example', role: 'chat' }, 'refused', 'refused']);
  const thread = chatServer.sent.find(item => item.method === 'thread/start')!.params!;
  expect(thread).toMatchObject({ sandbox: 'read-only', config: {
    'features.memories': false, 'memories.use_memories': false, 'memories.generate_memories': false,
    'features.shell_tool': false, 'features.plugins': false, 'web_search': 'disabled',
  } });
  expect(thread.developerInstructions).toContain('ext_');
  expect(thread.developerInstructions).not.toContain('sentry');
  expect((await mcp(chatServer.lease, 'tools/call', read)).error).toBeTruthy();

  script = [read];
  const task = { threadId: randomUUID(), role: 'analyst' as const, model: 'default', prompt: 'Проверь задачу',
    input: 'example', scope: { code: false as const, reason: 'none' as const } };
  await agent.graphAgent(task, new AbortController().signal, { workflowId: run.workflowId, runId: run.id });
  const step = leased()[1]!;
  expect(step.lease!.grantToken).not.toBe(chatServer.lease!.grantToken);
  expect(step.tools).toContain(name);
  expect(step.outputs).toEqual([{ title: 'example', role: 'analyst' }]);
  expect(beforeIdentity).toEqual([0, 0]);
  expect(subjects).toMatchObject([{ role: 'chat', area: 'mcp' }, { role: 'analyst', workflowId: run.workflowId, runId: run.id }]);
  expect(audit.filter(event => event.name === name && event.status === 'completed')).toHaveLength(2);
  allowed = false;
  authority.refresh();
  await say('Попробуй ещё раз');
  expect(chatServer.outputs.at(-1)).toBe('refused');
  allowed = true;
  await say('Повтори поиск');
  expect(chatServer.outputs.at(-1)).toBe('refused');
  await agent.handlers['chat.new']!();
  await say('Новый поиск');
  expect(leased().at(-1)!.outputs).toEqual([{ title: 'example', role: 'chat' }]);
});

it.each(['main', 'chat', 'step'])('revokes MCP while account/read is still pending on the %s session', async source => {
  const name = toolAlias('tracker', 'search');
  const call = { name, arguments: {} };
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  external = () => [{
    description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
    parse: args => args, policy: () => 'allow', async run(_, context) {
      signal = context.signal;
      await pending;
      return { found: 1 };
    },
  }];
  hang = true;
  await open('mcp');
  const task = { threadId: randomUUID(), role: 'analyst' as const, model: 'default', prompt: 'Проверь задачу',
    input: 'example', scope: { code: false as const, reason: 'none' as const } };
  const running = source === 'step' ?
    expect(agent.graphAgent(task, new AbortController().signal, { workflowId: run.workflowId, runId: run.id })).rejects.toThrow() :
    say('Проверь задачу');
  await vi.waitFor(() => expect(leased()[0]?.sent.some(item => item.method === 'turn/start')).toBe(true));
  const child = leased()[0]!;
  expect(child.tools).toContain(name);
  const result = mcp(child.lease, 'tools/call', call);
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  const resume = await (source === 'main' ? servers[0]! : child).delayRefresh();
  try {
    expect(signal!.aborted).toBe(true);
    release();
    expect((await result).error).toBeTruthy();
    expect((await mcp(child.lease, 'tools/list', {})).result?.tools).toEqual([]);
    expect((await mcp(child.lease, 'tools/call', call)).error).toBeTruthy();
  } finally {
    release();
    resume();
    if (source === 'main') await agent.handlers['chat.cancel']!('main');
    await running;
  }
});

it('denies access before starting any thread when the child signed in as someone else', async () => {
  childOwner = 'someone-else';
  await open('mcp');
  await say('Проверь задачу');
  expect(chat().error).toBe('unauthorized');
  const task = { threadId: randomUUID(), role: 'analyst' as const, model: 'default', prompt: 'Проверь задачу',
    input: 'example', scope: { code: false as const, reason: 'none' as const } };
  await expect(agent.graphAgent(task, new AbortController().signal, { workflowId: run.workflowId, runId: run.id })).rejects.toThrow();
  expect(beforeIdentity).toEqual([0, 0]);
  for (const child of leased()) {
    expect(child.closed).toBe(true);
    expect(child.sent.map(m => m.method)).not.toContain('thread/start');
    expect(child.sent.map(m => m.method)).not.toContain('turn/start');
  }
});

it('gives a step of a run the tools of its role for its own process, and none to a thread without a run', async () => {
  const task = { threadId: randomUUID(), role: 'analyst' as const, model: 'default', prompt: 'Собери сводку', input: 'Две ошибки', scope: { code: false as const, reason: 'none' as const } };
  script = [{ name: 'workflow_get', arguments: { id: run.workflowId } }, { name: 'workflow_get', arguments: { id: 'other' } }, create('other')];
  await agent.graphAgent(task, new AbortController().signal, { workflowId: run.workflowId, runId: run.id });
  const [server] = leased();
  expect(server!.tools.sort()).toEqual(['memory_search', 'watch_create', 'workflow_get']);
  expect(server!.outputs).toEqual([{ id: run.workflowId }, 'refused', 'refused']);
  expect((await mcp(server!.lease, 'tools/list', {})).result!.tools).toEqual([]);
  script = [];
  await agent.graphAgent({ ...task, threadId: randomUUID() }, new AbortController().signal);
  expect(leased()).toHaveLength(1);
});

it('helps with one open process and refuses the others', async () => {
  script = [{ name: 'workflow_get', arguments: { id: 'night-errors' } }, { name: 'workflow_get', arguments: { id: 'other' } }];
  const version = { revision: 1, digest };
  expect(await agent.assist({ id: 'night-errors', version, text: 'Что делает процесс?', generation: chat().generation })).toEqual({ text: 'Готово, черновик создан.', links: [] });
  expect(leased()[0]!.outputs).toEqual([{ id: 'night-errors' }, 'refused']);
  expect(JSON.stringify(leased()[0]!.sent.find(item => item.method === 'turn/start')!.params)).toContain('night-errors');
});

it('stops a turn with the button, keeps the conversation and closes it when the person signs out', async () => {
  await open('design');
  hang = true;
  const sending = say('Долгая задача');
  await vi.waitFor(() => expect(leased()[0]?.sent.some(item => item.method === 'turn/start')).toBe(true));
  const lease = leased()[0]!.lease!;
  await agent.handlers['chat.cancel']!('main');
  await sending;
  expect(chat().error).toBe('interrupted');
  expect((await mcp(lease, 'tools/list', {})).result!.tools).toEqual([]);
  hang = false;
  expect(await say('Короткая задача')).toMatchObject({ text: 'Готово, черновик создан.' });
  expect(leased()).toHaveLength(1);
  await Promise.resolve(agent.handlers['auth.signOut']!({ pendingOnly: false })).catch(() => {});
  expect(leased()[0]!.closed).toBe(true);
});

it.each(['design', 'mcp'] as const)('says that the tools are unavailable instead of answering without them (%s)', async kind => {
  await agent.close();
  start(false);
  await agent.status();
  await open(kind);
  expect(() => agent.handlers['chat.send']!({ threadId: 'main', requestId: randomUUID(), text: 'Создай процесс', generation: chat().generation })).toThrow('недоступны');
  expect(chat().busy).toBe(false);
});
