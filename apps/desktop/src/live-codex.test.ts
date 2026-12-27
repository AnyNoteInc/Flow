import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Transport } from '@flow/codex-client';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { normalizeIssue } from '@flow/integrations';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { defaultPresets, type GraphNode, type RoutedEvent } from '@flow/shared';
import { createHost } from '../../codex-host/dist/host.js';
import { startAgent } from './agent';
import { companySummary } from './company-summary';

// S6-17.3e2: the core's agent and the real codex-host outside the test profile, down to the JSON-RPC
// messages. Only the app-server is replaced, by one as strict as the pinned Codex 0.179.0: it takes any
// model name when a thread starts, fails the turn on an unknown one, and answers in prose unless
// the turn carries an output schema.
const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: true, on: vi.fn(), off: vi.fn() }, shell: {}, dialog: {} }));
vi.mock('./computer', () => ({ computerStatus: () => ({ handlers: {}, usable: async () => undefined, status: vi.fn(async () => ({})), close: vi.fn(), accountChanged: vi.fn() }) }));

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
const reasoning = { supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: '' })), defaultReasoningEffort: 'medium' };
const catalog = [
  { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', hidden: false, isDefault: true, ...reasoning },
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false, isDefault: false, ...reasoning },
  { id: 'gpt-review', displayName: 'Internal', hidden: true, isDefault: false, ...reasoning },
];
let sent: Rpc[], says: string, matches: boolean;
function strictCodex(home: string): Transport {
  let receive: (message: unknown) => void;
  const models = new Map<string, string>();
  return {
    start(listener) { receive = listener; },
    async close() {},
    send(raw) {
      const { id, method, params = {} } = raw as Rpc;
      sent.push(raw as Rpc);
      const respond = (result: unknown) => queueMicrotask(() => receive({ id, result }));
      switch (method) {
        case 'initialize': return respond({ userAgent: 'flow/test (strict)', codexHome: home });
        case 'account/read': return respond({ account: { type: 'chatgpt', planType: 'plus' }, userId: 'employee' });
        case 'model/list': return respond({ data: catalog, nextCursor: null });
        case 'thread/memory/read': return respond({ summary: null });
        case 'thread/unsubscribe': return respond({ status: 'unsubscribed' });
        // No plugin server for any thread: every thread without computer use asks (S7-13).
        case 'mcpServerStatus/list': return respond({ data: [], nextCursor: null });
        case 'thread/start': {
          const thread = randomUUID(), model = String(params.model ?? 'gpt-6.3-astra');
          models.set(thread, model);
          return respond({ thread: { id: thread }, model, cwd: params.cwd, approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } });
        }
        case 'turn/start': {
          const threadId = String(params.threadId), turnId = randomUUID();
          const known = catalog.some(item => item.id === models.get(threadId));
          respond({ turn: { id: turnId, status: 'inProgress' } });
          const fields = Object.keys((params.outputSchema as { properties?: object } | undefined)?.properties ?? {});
          const text = fields.length ? JSON.stringify(Object.fromEntries(fields.map(name => [name, name === 'match' ? matches : says]))) : says;
          setTimeout(() => {
            if (known) receive({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } } });
            receive({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: known ? 'completed' : 'failed' } } });
          });
          return;
        }
        default: if (id !== undefined) respond({});
      }
    },
  };
}

let home: string, db: Storage, agent: ReturnType<typeof startAgent>, host: ReturnType<typeof createHost>;
let config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>;
const before = process.resourcesPath;
beforeEach(async () => {
  vi.stubGlobal('QA_REPLAY', false);
  vi.stubGlobal('CODEX_VERSION', 'test');
  sent = [];
  says = 'Готово.';
  matches = true;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-codex-')));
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
    host = createHost({ home: CODEX_HOME, cwd: FLOW_CHAT_CWD, version: 'test', transport: () => strictCodex(CODEX_HOME), live: () => strictCodex(CODEX_HOME),
      post: message => queueMicrotask(() => worker.emit('message', message)) });
    return worker;
  });
  agent = startAgent({ home, config, redactor, logs, publish: vi.fn(), readMemory: () => ({}), vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() },
    conversations: { history: db.chats, repo: () => false, kinds: ['personal', 'process'], disconnect: vi.fn(), targets: () => [], dispatch: vi.fn() } });
  await agent.status();
});
afterEach(async () => {
  await agent.close();
  await config.close();
  await logs.close();
  db.close();
  Object.defineProperty(process, 'resourcesPath', { value: before, configurable: true });
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const link = 'https://sentry.corp.test/organizations/acme/issues/7/';
const error = (id: number): RoutedEvent => normalizeIssue({ id: String(id), shortId: 'CHECKOUT-' + id, project: { slug: 'checkout' }, level: 'error',
  status: 'unresolved', title: 'TypeError: total is undefined', firstSeen: '2026-12-20T09:00:00Z', lastSeen: '2026-12-20T09:00:00Z' },
link.replace('/7/', '/' + id + '/'));
const analyst = (model = 'default') => ({ id: 'analyst', name: 'Аналитик', type: 'agent', position: [0, 0],
  parameters: { role: 'analyst', model, prompt: 'Сгруппируй ошибки за сутки.' } }) as Extract<GraphNode, { type: 'agent' }>;
function summary(presets = defaultPresets) {
  return companySummary({ agent: agent.graphAgent, run: { event: error(7) }, presets,
    recent: () => Array.from({ length: 50 }, (_, index) => error(index + 10)),
    connection: () => ({ kind: 'sentry' }) as never });
}
const started = () => sent.find(item => item.method === 'thread/start' && item.params?.developerInstructions)!.params!;

it('runs an analyst step on a day of company errors in the model Codex chose itself', async () => {
  says = 'Пять ошибок в расчёте суммы. Подробности: ' + link + '\nСледующий шаг — проверить скидки.';
  const run = summary(), signal = new AbortController().signal;
  await run.apply({ id: 'collect', name: 'Ошибки', type: 'collect', position: [0, 0], parameters: { source: 'sentry', connection: 'sentry' } } as GraphNode, signal);
  const result = await run.apply(analyst(), signal);
  expect(result).toMatchObject({ summary: 'Пять ошибок в расчёте суммы. Подробности: [ссылка]\nСледующий шаг — проверить скидки.' });
  expect(started()).not.toHaveProperty('model');
  const turn = sent.find(item => item.method === 'turn/start')!.params!;
  expect(JSON.stringify(turn.input)).toContain(link);
  expect(turn.outputSchema).toEqual({ type: 'object', properties: { report: { type: 'string' } }, required: ['report'], additionalProperties: false });
});

it.each([
  ['the role preset', summaryPreset('gpt-6.2-sol'), analyst()],
  ['the step', defaultPresets, analyst('gpt-6.2-sol')],
])('asks for the model named in %s', async (_name, presets, node) => {
  await summary(presets).apply(node, new AbortController().signal);
  expect(started()).toMatchObject({ model: 'gpt-6.2-sol' });
});

it('fails the step when the account has no such model', async () => {
  await expect(summary().apply(analyst('gpt-4-gone'), new AbortController().signal)).rejects.toThrow();
});

it('lists the models of the account for the role settings, without the hidden ones', async () => {
  expect(await agent.handlers['settings.models']!()).toEqual([
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', isDefault: true, efforts: ['low', 'medium', 'high'], effort: 'medium' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: false, efforts: ['low', 'medium', 'high'], effort: 'medium' },
  ]);
});

// S8-10: whether a change is what the person described, decided in a sealed thread of its own.
it.each([true, false])('asks a sealed thread whether a change is what the person waits for (%s)', async match => {
  matches = match;
  says = 'Срок назван: пятница. ' + link;
  const verdict = await agent.checkWatch(agent.owner()!, { condition: 'Назван срок', before: 'Разбираемся', now: 'Починим в пятницу' }, new AbortController().signal);
  expect(verdict).toEqual({ match, summary: 'Срок назван: пятница. [ссылка]' });
  expect(started()).toMatchObject({ sandbox: 'read-only', config: { 'features.shell_tool': false, 'features.memories': false, 'features.plugins': false } });
  expect(String(started().cwd)).toContain(join('workspace', 'sealed'));
  const turn = JSON.stringify(sent.find(item => item.method === 'turn/start')!.params);
  for (const part of ['Назван срок', 'Разбираемся', 'Починим в пятницу']) expect(turn).toContain(part);
  // What was read never becomes an instruction of the thread.
  expect(JSON.stringify(started())).not.toContain('Починим');
  expect(readdirSync(join(home, 'workspace', 'sealed'))).toEqual([]);
});

it('does not check a watch of another account', async () => {
  await expect(agent.checkWatch('f'.repeat(64), { condition: 'Назван срок', before: '', now: 'Завтра' }, new AbortController().signal)).rejects.toThrow();
  expect(sent.some(item => item.method === 'turn/start')).toBe(false);
});

function summaryPreset(model: string) {
  return { ...defaultPresets, analyst: { ...defaultPresets.analyst, model } };
}
