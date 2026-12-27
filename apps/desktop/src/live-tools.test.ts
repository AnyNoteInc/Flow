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
import { createScreenLock } from '@flow/screen';
import { defaultPolicy, toolAuthority, type ExternalOperation, type ToolAudit, type ToolCatalog } from '@flow/mcp';
import { startGateway } from '@flow/mcp-gateway/server';
import { toolAlias, type ChatState, type ComputerCard, type InternalTool, type ToolLease, type ToolSubject } from '@flow/shared';
import { createHost } from '../../codex-host/dist/host.js';
import { startAgent, writtenSoFar } from './agent';
import { computerAccess, type ComputerAccess } from './computer-access';

// S6-17.3e4: gateway tools outside the test profile. The core's agent, codex-host, the gateway and the
// authority are the real ones. Only the app-server is replaced. Like the pinned Codex 0.179.0 it reads the
// lease from its environment once, lists the tools when a thread opens and sends no ticket of its own.
const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: true, on: vi.fn(), off: vi.fn() }, shell: {}, dialog: { showMessageBox: async () => ({ response: 1 }) } }));
const usable = vi.hoisted(() => vi.fn<() => Promise<string | undefined>>());
vi.mock('./computer', () => ({ computerStatus: () => ({ handlers: {}, usable, status: vi.fn(async () => ({})), close: vi.fn(), accountChanged: vi.fn() }) }));

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
// What this fake Codex keeps on disk between its processes.
let stored: Set<string>;
interface Server { lease?: ToolLease; sent: Rpc[]; tools: string[]; closed: boolean; outputs: unknown[]; delayRefresh(): Promise<() => void> }
type Step = { name: string; arguments: Record<string, unknown> } | { ask: string; app?: string } | { write: string };
let servers: Server[], script: Step[], hang: boolean;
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
function appServer(home: string, lease?: ToolLease, computer?: string): Transport {
  const asked = new Map<number, (action?: string) => void>();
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
      const { id, method, params = {}, result: reply } = raw as Rpc & { result?: { action?: string } };
      if (!method) { asked.get(id!)?.(reply?.action); return; }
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
        // S7-13: the core asks which servers a chat thread got.
        case 'mcpServerStatus/list': return respond({ data: lease ? [{ name: 'flow', runtimeStatus: 'connected', tools: {} },
          ...(computer ? [{ name: 'cua_repl', runtimeStatus: 'connected', tools: { js: {} } }] : [])] : [], nextCursor: null });
        case 'mcpServer/tool/call': return respond({ content: [] });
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
            const profile = (params.config as Record<string, unknown> | undefined)?.default_permissions;
            respond({ thread: { id: thread }, model: 'gpt-6.3-astra', cwd: params.cwd, approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user',
              sandbox: { type: 'readOnly', networkAccess: false }, ...(profile ? { activePermissionProfile: { id: profile } } : {}) });
          });
          return;
        }
        case 'turn/start': {
          const threadId = String(params.threadId), turnId = randomUUID();
          respond({ turn: { id: turnId, status: 'inProgress' } });
          if (hang) return;
          void (async () => {
            await new Promise(resolve => setImmediate(resolve));
            for (const call of script) {
              if ('write' in call) {
                receive({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'text', delta: call.write } });
                await new Promise(resolve => setTimeout(resolve, 260));
                continue;
              }
              if ('ask' in call) {
                const question = 5000 + server.outputs.length;
                receive({ id: question, method: 'mcpServer/elicitation/request', params: { threadId, turnId, serverName: 'cua_repl', mode: 'form', message: 'Allow?',
                  requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', tool_name: call.ask,
                    tool_params: { app: call.app ?? 'com.apple.mail' }, tool_params_display: [{ name: 'app', value: 'Почта' }] } } });
                server.outputs.push(await new Promise(resolve => asked.set(question, resolve)));
                continue;
              }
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
let programs: ComputerAccess;
const publish = vi.fn();
const before = process.resourcesPath, digest = 'd'.repeat(64), card = randomUUID();
const run = { id: randomUUID(), workflowId: 'night-errors' };
beforeEach(async () => {
  vi.stubGlobal('QA_REPLAY', false);
  vi.stubGlobal('CODEX_VERSION', 'test');
  stored = new Set(); servers = []; script = []; audit = []; hang = false; held = Promise.resolve();
  childOwner = 'employee'; beforeIdentity = [];
  usable.mockReset().mockResolvedValue(undefined);
  publish.mockReset();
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
  authority = toolAuthority({ operations: () => ({ ...operations, ...programs.tools }), sensitive: () => false, lifetime: 310_000,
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
      live: (_runs, lease, computer) => appServer(CODEX_HOME, lease, computer), post: message => queueMicrotask(() => worker.emit('message', message)) });
    return worker;
  });
  start(true);
  await agent.status();
});
function start(tools: boolean) {
  programs = computerAccess({ store: db.computer, owner: generation => agent.owner(generation), own: ['org.flow.desktop'], enabled: () => true,
    redact: text => text, withScreen: createScreenLock(), changed: vi.fn(), log: vi.fn(), decided: (...args) => agent.decided(...args) });
  agent = startAgent({ home, config, redactor: createRedactor(), logs, publish, programs, readMemory: () => ({ memoryEnabled: true }), vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() },
    ...(tools && { tools: authority, endpoint: gateway.endpoint }),
    conversations: { history: db.chats, repo: () => false, kinds: ['personal', 'process', 'branch'], facts: () => '{"connections":[{"name":"sentry"}]}',
      disconnect: vi.fn(), targets: () => [], dispatch: vi.fn() } });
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
async function say(text: string) {
  await agent.handlers['chat.send']!({ threadId: 'main', requestId: randomUUID(), text, generation: chat().generation });
  await vi.waitFor(() => expect(chat().busy).toBe(false));
  return chat().messages.at(-1);
}
const leased = () => servers.filter(server => server.lease);
const create = (id: string) => ({ name: 'workflow_create', arguments: { graph: { id } } });

it('builds a process in a live chat, and takes the links from the core, not from the answer', async () => {
  script = [create('night-errors'), { name: 'workflow_publish', arguments: { id: 'night-errors' } }];
  expect(await say('Собирай ошибки по ночам')).toMatchObject({ role: 'assistant', text: 'Готово, черновик создан.', links: [
    { kind: 'draft', id: 'night-errors', version: { revision: 1, digest } }, { kind: 'decision', cardId: card }] });
  const [server] = leased();
  expect(server!.tools).toEqual(expect.arrayContaining(['workflow_create', 'workflow_get', 'workflow_publish']));
  expect(server!.tools).toEqual(expect.arrayContaining(['memory_search', 'watch_create', 'browser_read', 'confirm_action']));
  const thread = server!.sent.find(item => item.method === 'thread/start')!.params!;
  expect(thread).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', config: { 'features.memories': true, 'features.shell_tool': false, 'features.plugins': false } });
  // Flow's own processes are not somebody else's text: the chat stays remembered.
  expect(chat()).toMatchObject({ memoryEnabled: true, memoryAvailable: true });
  expect(thread.developerInstructions).toContain('{"connections":[{"name":"sentry"}]}');
  expect(JSON.stringify(server!.sent)).not.toContain(server!.lease!.grantToken);
});

it('keeps one conversation in one process, and its key opens nothing between turns', async () => {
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
  await say('Первый вопрос');
  await agent.handlers['chat.new']!();
  await say('Другая задача');
  const [first, second] = leased();
  expect(first!.closed).toBe(true);
  expect(second!.lease!.grantToken).not.toBe(first!.lease!.grantToken);
  expect(second!.lease!.threadId).not.toBe(first!.lease!.threadId);
});

it('reopens the conversation when the core changed its key', async () => {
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

it('keeps the model, the effort and the context usage with the session, with tools', async () => {
  const identity = () => ({ threadId: 'main', generation: chat().generation });
  const pick = (model: string, effort?: string) => agent.handlers['chat.model']!({ ...identity(), model, ...(effort && { effort }) });
  const last = () => leased().flatMap(server => server.sent).findLast(item => item.method === 'turn/start')!.params!;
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
  await pick('gpt-6.3-astra', 'high');
  await say('Создай процесс');
  expect(last()).toMatchObject({ model: 'gpt-6.3-astra', effort: 'high' });
  // The earlier session comes back with the choice made after its last message.
  await agent.handlers['chat.open']!({ ...identity(), id: first });
  expect(chat()).toMatchObject({ model: { model: 'gpt-6.2-sol', effort: 'high' }, context: { tokens: 62_000, window: 272_000 } });
  await say('Дальше');
  expect(last()).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' });
});

it('applies a permission changed between turns to the open conversation', async () => {
  await say('Первый вопрос');
  denied.add('workflow_create');
  script = [create('forbidden')];
  expect(await say('Создай процесс')).not.toHaveProperty('links');
  // Another list of tools: a new process, whose Codex reads it anew (S8-06).
  expect(leased().at(-1)!.outputs).toEqual(['refused']);
  expect(audit.at(-1)).toMatchObject({ name: 'workflow_create', status: 'denied' });
});

const tracker = (allowed = () => true): ExternalOperation => ({
  description: { name: toolAlias('tracker', 'search'), description: 'Read issues', inputSchema: { type: 'object' } },
  parse: args => args, run: () => ({ found: 1 }), policy: () => allowed() ? 'allow' : 'deny' });
const search = { name: toolAlias('tracker', 'search'), arguments: {} };
const page = { name: 'browser_read', arguments: {} };

it('goes on with a session about processes, observations or servers in the one chat', async () => {
  for (const kind of ['design', 'watch', 'mcp'] as const) {
    const id = randomUUID();
    db.chats.store(agent.owner()!, id, { kind }, [{ role: 'user', text: 'Раньше' }, { role: 'assistant', text: 'Да' }], { memory: false });
    await agent.handlers['chat.open']!({ threadId: 'main', generation: chat().generation, id });
    expect(chat()).toMatchObject({ route: { kind: 'personal' }, session: id });
    await say('Дальше');
    expect(leased().at(-1)!.tools).toEqual(expect.arrayContaining(['workflow_create', 'watch_create', 'browser_read']));
    expect(db.chats.archive(agent.owner()!, id)).toMatchObject({ route: { kind: 'personal' }, messages: [{}, {}, { text: 'Дальше' }, {}] });
  }
  await agent.handlers['chat.new']!();
  expect(chat().route).toEqual({ kind: 'personal' });
});

it.each([['a server', search], ['a page', page]])('stops remembering a session once it holds what %s returned, for good', async (_, call) => {
  external = () => [tracker()];
  await say('Привет');
  const child = leased()[0]!;
  expect(child.tools).toEqual(expect.arrayContaining([search.name, 'browser_read', 'workflow_create']));
  expect(chat()).toMatchObject({ memoryEnabled: true, memoryAvailable: true });
  expect(chat()).not.toHaveProperty('external');
  script = [call];
  await say('Посмотри');
  expect(child.outputs).toHaveLength(1);
  expect(chat()).toMatchObject({ external: true, memoryEnabled: false, memoryAvailable: false });
  await expect(agent.handlers['memory.codex.setForThread']!('main', true)).rejects.toThrow('Память отключена.');
  script = [];
  await say('Дальше');
  expect(child.sent.findLast(item => item.method === 'thread/memoryMode/set')!.params).toMatchObject({ mode: 'disabled' });
  const session = chat().session!;
  await agent.handlers['chat.new']!();
  expect(chat()).toMatchObject({ memoryEnabled: true });
  expect(chat()).not.toHaveProperty('external');
  await agent.handlers['chat.open']!({ threadId: 'main', generation: chat().generation, id: session });
  expect(chat()).toMatchObject({ external: true, memoryEnabled: false, memoryAvailable: false });
  await say('Ещё раз');
  const next = leased().at(-1)!;
  expect(next.lease!.grantToken).not.toBe(child.lease!.grantToken);
  expect(next.sent.find(item => item.method === 'thread/resume')!.params).toMatchObject({ config: { 'features.memories': false } });
});

it('remembers again after the memory was reset', async () => {
  script = [page];
  await say('Открой страницу');
  await agent.handlers['memory.codex.reset']!();
  expect(leased()[0]!.closed).toBe(true);
  script = [];
  await say('Обычный вопрос');
  expect(chat().memoryEnabled).toBe(true);
  await agent.handlers['memory.codex.setForThread']!('main', false);
  expect(chat().memoryEnabled).toBe(false);
});

it('lists and calls an approved external read through live MCP chat and a separate run lease', async () => {
  const name = toolAlias('tracker', 'search');
  let allowed = true;
  const subjects: ToolSubject[] = [];
  external = subject => {
    subjects.push(subject);
    return [{
      description: { name, description: 'Read issues', inputSchema: { type: 'object' } },
      parse: args => args, run: args => ({ title: args.query, role: subject.role }), policy: () => allowed ? 'allow' : 'deny',
    }];
  };
  const read = { name, arguments: { query: 'example' } };
  script = [read];
  await say('Проверь задачу');
  const chatServer = leased()[0]!;
  expect(chatServer.tools).toContain(name);
  expect(chatServer.outputs).toEqual([{ title: 'example', role: 'chat' }]);
  const thread = chatServer.sent.find(item => item.method === 'thread/start')!.params!;
  expect(thread).toMatchObject({ sandbox: 'read-only', config: {
    'memories.disable_on_external_context': true, 'features.shell_tool': false, 'features.plugins': false, 'web_search': 'disabled',
  } });
  expect(thread.developerInstructions).toContain('ext_');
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
  expect(subjects).toMatchObject([{ role: 'chat', area: 'personal' }, { role: 'analyst', workflowId: run.workflowId, runId: run.id }]);
  expect(audit.filter(event => event.name === name && event.status === 'completed')).toHaveLength(2);
  allowed = false;
  authority.refresh();
  await say('Попробуй ещё раз');
  expect(leased().at(-1)).toMatchObject({ outputs: ['refused'], tools: expect.not.arrayContaining([name]) });
  // S8-06: what the person allows again works from the next message, in the same chat.
  allowed = true;
  await say('Повтори поиск');
  expect(leased().at(-1)!.outputs.at(-1)).toEqual({ title: 'example', role: 'chat' });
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

it('has a server that was switched on during the session in the next message, in the same thread (S8-06)', async () => {
  const name = toolAlias('docs', 'search'), read = vi.fn(() => ({ untrustedText: 'PAY-241' }));
  await say('Привет');
  external = () => [{ description: { name, description: 'Поиск', inputSchema: { type: 'object' } }, policy: () => 'allow', parse: args => args, run: read }];
  script = [{ name, arguments: { query: 'PAY-241' } }];
  await say('Найди PAY-241');
  const [first, second] = leased();
  expect([first!.closed, first!.tools.includes(name), second!.tools.includes(name)]).toEqual([true, false, true]);
  expect(second!.outputs).toEqual([{ untrustedText: 'PAY-241' }]);
  expect(second!.sent.some(item => item.method === 'thread/resume')).toBe(true);
  // Nothing changed: the same process goes on.
  await say('Найди ещё раз');
  expect(leased()).toHaveLength(2);
  external = () => [];
  await say('А теперь?');
  expect(leased()[2]!.tools).not.toContain(name);
  expect(read).toHaveBeenCalledTimes(2);
});

it('waits for a gateway that starts again, and works through its new address (S8-06)', async () => {
  await say('Привет');
  const { session } = chat();
  agent.decided(session!, { text: 'Человек отклонил карточку.', shown: 'Отклонено.' });
  const worker = fork.mock.results[0]!.value as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  worker.kill.mockImplementation(() => { queueMicrotask(() => worker.emit('exit')); });
  await gateway.close();
  agent.gatewayLost();
  expect(worker.kill).toHaveBeenCalledOnce();
  expect(await agent.status()).toMatchObject({ available: false });
  expect(fork).toHaveBeenCalledTimes(1);
  gateway = await startGateway(() => authority.denied(), frame => authority.respond(frame));
  agent.gatewayBack(gateway.endpoint);
  await vi.waitFor(async () => expect(await agent.status()).toMatchObject({ available: true }));
  expect(fork).toHaveBeenCalledTimes(2);
  // The person is still in the same session, and the agent hears what was decided before the break.
  await vi.waitFor(() => expect(chat()).toMatchObject({ session, messages: [{ text: 'Привет' }, { role: 'assistant' }, { text: 'Отклонено.' }] }));
  script = [create('night-errors')];
  expect(await say('Собирай ошибки по ночам')).toMatchObject({ links: [{ kind: 'draft', id: 'night-errors' }] });
  expect(JSON.stringify(leased().at(-1)!.sent.filter(item => item.method === 'turn/start'))).toContain('Человек отклонил карточку.');
});

it('goes on without the tools while the gateway stays away, and takes them back when nothing runs', async () => {
  const workers = () => fork.mock.results.map(item => item.value as EventEmitter & { kill: ReturnType<typeof vi.fn> });
  const mortal = () => { for (const worker of workers()) worker.kill.mockImplementation(() => { queueMicrotask(() => worker.emit('exit')); }); };
  mortal();
  agent.gatewayLost();
  agent.gatewayBack();
  await vi.waitFor(async () => expect(await agent.status()).toMatchObject({ available: true }));
  mortal();
  hang = true;
  await agent.handlers['chat.send']!({ threadId: 'main', requestId: randomUUID(), text: 'Долгий вопрос', generation: chat().generation });
  await vi.waitFor(() => expect(servers.some(server => server.sent.some(item => item.method === 'turn/start'))).toBe(true));
  agent.gatewayBack(gateway.endpoint);
  expect(workers()[1]!.kill).not.toHaveBeenCalled();
  hang = false;
  await agent.handlers['chat.cancel']!('main');
  await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(3));
  await vi.waitFor(async () => expect(await agent.status()).toMatchObject({ available: true }));
  await say('Что ты умеешь?');
  expect(leased().at(-1)!.tools).toContain('workflow_create');
});

it('answers without tools when the gateway is gone', async () => {
  await agent.close();
  start(false);
  await agent.status();
  usable.mockResolvedValue('/Applications/ChatGPT.app');
  await say('Создай процесс');
  expect(chat()).not.toHaveProperty('error');
  expect(leased()).toEqual([]);
  expect(servers.flatMap(server => server.sent).find(item => item.method === 'thread/start')!.params).toMatchObject({ approvalPolicy: 'never' });
});

const cards = () => programs.handlers['inbox.computer']!({ generation: chat().generation }) as ComputerCard[];
async function decide(decision: 'approve' | 'look' | 'reject') {
  await vi.waitFor(() => expect(cards()).toHaveLength(1));
  const { id, digest } = cards()[0]!;
  return programs.handlers['inbox.decideComputer']!({ generation: chat().generation, id, version: 1, digest, decision });
}
const users = () => chat().messages.filter(message => message.role === 'user');

it('works in a program the person let it into, and the session is not remembered (S8-08)', async () => {
  usable.mockResolvedValue('/Applications/ChatGPT.app');
  script = [{ ask: 'get_app_state' }, { ask: 'click' }];
  const working = say('Разбери почту');
  await decide('look');
  await working;
  expect(leased()[0]!.outputs).toEqual(['accept', 'decline']);
  expect(chat()).toMatchObject({ external: true, memoryEnabled: false });
  expect(chat()).not.toHaveProperty('progress');
});

it('asks nothing of the person after the stop, and enters no program', async () => {
  usable.mockResolvedValue('/Applications/ChatGPT.app');
  script = [{ ask: 'get_app_state' }];
  const working = say('Разбери почту');
  await vi.waitFor(() => expect(cards()).toHaveLength(1));
  await agent.handlers['chat.cancel']!('main');
  await working;
  expect(chat().error).toBe('interrupted');
  expect(cards()).toEqual([]);
  expect(leased()[0]!.outputs).not.toContain('accept');
  expect(chat()).not.toHaveProperty('external');
});

it('never sends a message stopped while Computer Use is being checked', async () => {
  let checked!: (bundle?: string) => void;
  usable.mockReturnValue(new Promise(resolve => { checked = resolve; }));
  const working = say('Разбери почту');
  await agent.handlers['chat.cancel']!('main');
  checked('/Applications/ChatGPT.app');
  await working;
  expect(chat().error).toBe('interrupted');
  expect(leased()).toEqual([]);
});

it('goes on by itself after an approved list, once, and may then act in that program', async () => {
  usable.mockResolvedValue('/Applications/ChatGPT.app');
  // The agent has looked first: a list for a program it has not been in says nothing.
  script = [{ ask: 'get_app_state' }];
  const looked = say('Посмотри почту');
  await vi.waitFor(() => expect(cards()).toHaveLength(1));
  await decide('look');
  await looked;
  script = [{ name: 'confirm_action', arguments: { title: 'Удалить 2 письма', items: ['Счёт', 'Отчёт'], app: 'com.apple.mail' } }];
  expect(await say('Удали лишнее')).toMatchObject({ links: [{ kind: 'decision', cardId: cards()[0]!.id }] });
  script = [{ ask: 'press_key' }];
  await expect(decide('approve')).resolves.toEqual({ result: 'applied' });
  await vi.waitFor(() => expect(leased()[0]!.outputs).toHaveLength(3));
  await vi.waitFor(() => expect(chat().busy).toBe(false));
  expect(leased()[0]!.outputs[2]).toBe('accept');
  expect(users().at(-1)).toMatchObject({ decision: true, text: expect.stringContaining('- Счёт') });
  expect(leased()[0]!.sent.filter(item => item.method === 'turn/start')).toHaveLength(3);
  expect(cards()).toEqual([]);
  expect(db.chats.archive(agent.owner()!, chat().session!).messages.filter(message => message.decision)).toHaveLength(1);
});

it('carries a refusal with the next message, and an approval waits until its session is open', async () => {
  const list = (title: string) => [{ name: 'confirm_action', arguments: { title, items: ['Письмо'] } }];
  script = list('Удалить письмо');
  await say('Удали');
  const { id } = cards()[0]!;
  await decide('reject');
  const turns = () => leased().flatMap(server => server.sent).filter(item => item.method === 'turn/start');
  expect(turns()).toHaveLength(1);
  script = list('Отправить письмо');
  await say('Тогда отправь');
  expect(users().slice(-2)).toMatchObject([{ decision: true, text: 'Отклонено: «Удалить письмо».' }, { text: 'Тогда отправь' }]);
  expect(turns()[1]!.params!.input).toMatchObject([{ text: 'Человек отклонил карточку ' + id + '. Не делай того, что в ней.\n\nТогда отправь' }]);
  const session = chat().session!;
  await agent.handlers['chat.new']!();
  script = [];
  await expect(decide('approve')).resolves.toEqual({ result: 'applied', later: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(turns()).toHaveLength(2);
  expect(chat().messages).toEqual([]);
  await agent.handlers['chat.open']!({ threadId: 'main', generation: chat().generation, id: session });
  await vi.waitFor(() => expect(turns()).toHaveLength(3));
  await vi.waitFor(() => expect(chat().busy).toBe(false));
  expect(users().at(-1)).toMatchObject({ decision: true, text: expect.stringContaining('Разрешено: «Отправить письмо».') });
});

it('shows the answer while it is written, without a half of a secret', async () => {
  script = [{ write: 'Нашёл письмо от Веры. Токен ghp_' }, { write: 'abcdefghijklmnopqrstuvwxyz0123456789 лежит' }];
  await say('Что там?');
  const shown = publish.mock.calls.filter(([channel]) => channel === 'chat.progress').map(([, value]) => value as { text?: string; generation: number });
  expect(shown.length).toBeGreaterThan(0);
  expect(shown[0]).toEqual({ generation: chat().generation, text: 'Нашёл письмо от Веры. Токен ' });
  expect(JSON.stringify(shown)).not.toContain('ghp_');
  expect(chat()).not.toHaveProperty('progress');
  const same = (text: string) => text;
  expect(writtenSoFar('Ключ:\n-----BEGIN PRIVATE KEY-----\nMIIE abc def', same)).toBe('Ключ:\n');
  expect(writtenSoFar('Готово. ', same)).toBe('Готово. ');
});
