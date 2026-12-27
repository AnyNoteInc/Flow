import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor, createSessionLogger } from '@flow/logging';
import type { ChatState, DesktopBundle, HostRequest } from '@flow/shared';
import { startAgent } from './agent';

// S8-07, S8-08: how a message, the person's decisions and a stop travel between the chat and Codex.
const fork = vi.hoisted(() => vi.fn());
const usable = vi.hoisted(() => vi.fn<() => Promise<DesktopBundle | undefined>>());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: true, on: vi.fn(), off: vi.fn() }, shell: {}, dialog: {} }));
vi.mock('./computer', () => ({ computerStatus: () => ({ handlers: {}, usable, lost: vi.fn(), status: vi.fn(async () => ({})), close: vi.fn(), accountChanged: vi.fn() }) }));

type Send = Extract<HostRequest, { method: 'send' }>;
const user = '1'.repeat(64), before = process.resourcesPath;
const programs = { begin: vi.fn(() => ({ ask: vi.fn(async () => true), end: vi.fn() })), reset: vi.fn(), forget: vi.fn() };
const removed = vi.fn(), session = randomUUID();
let home: string, db: Storage, agent: ReturnType<typeof startAgent>, worker: EventEmitter & { kill(): void; postMessage(request: HostRequest): void };
let config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>;
let commands: HostRequest[];

beforeEach(async () => {
  vi.stubGlobal('QA_REPLAY', false);
  vi.stubGlobal('CODEX_VERSION', 'test');
  vi.clearAllMocks();
  usable.mockResolvedValue('/Applications/ChatGPT.app');
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-agent-chat-')));
  mkdirSync(join(home, 'app', 'codex', 'bin'), { recursive: true });
  for (const name of ['codex', 'codex.exe']) writeFileSync(join(home, 'app', 'codex', 'bin', name), '');
  Object.defineProperty(process, 'resourcesPath', { value: join(home, 'app'), configurable: true });
  config = createConfigService(home, vi.fn());
  const redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  commands = [];
  worker = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage(request: HostRequest) {
    commands.push(request);
    if (request.method === 'status') worker.emit('message', { id: request.id, type: 'account', owner: user, method: 'chatgpt', pending: false, session });
    else if (request.method !== 'send' && 'id' in request) worker.emit('message', { id: request.id, type: 'ok' });
  } });
  fork.mockReturnValue(worker);
  agent = startAgent({ home, config, redactor, logs, publish: vi.fn(), readMemory: () => ({}), programs, removed, endpoint: { port: 4000, token: '2'.repeat(64) },
    tools: { issue: vi.fn(), clear: vi.fn(), resetChats: vi.fn(), refresh: vi.fn() } as never,
    vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() },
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
const chat = () => agent.handlers['chat.state']!('main') as ChatState;
const sends = () => commands.filter((command): command is Send => command.method === 'send');
const say = (text: string) => agent.handlers['chat.send']!({ threadId: 'main', generation: chat().generation, text });
const sent = async (count: number) => { await vi.waitFor(() => expect(sends()).toHaveLength(count)); return sends()[count - 1]!; };
async function answer({ id }: Send, text = 'Готово.') {
  worker.emit('message', { id, type: 'answer', text });
  await vi.waitFor(() => expect(chat().messages.findLast(message => message.role === 'assistant')).toMatchObject({ text }));
}
const settled = () => new Promise(resolve => setTimeout(resolve, 30));
const approval = { go: true, app: 'com.apple.mail', text: 'Человек разрешил карточку 1.', shown: 'Разрешено: «Удалить».' };

it('gives an approval with its program to the very next answer, and a refusal to the next message', async () => {
  say('Разбери почту');
  await answer(await sent(1));
  expect(programs.begin).toHaveBeenLastCalledWith(chat().session, [], expect.anything());
  expect(agent.decided(chat().session!, { ...approval, until: Date.now() + 60_000 })).toBe(true);
  const next = await sent(2);
  expect(next.text).toBe(approval.text);
  expect(programs.begin).toHaveBeenLastCalledWith(chat().session, ['com.apple.mail'], expect.anything());
  expect(chat().messages.at(-1)).toEqual({ role: 'user', text: approval.shown, decision: true });
  await answer(next, 'Удалено.');
  agent.decided(chat().session!, { text: 'Человек отклонил карточку 2.', shown: 'Отклонено: «Отправить».' });
  // Shown at once, sent with what the person writes next, and not shown twice.
  expect(chat().messages.at(-1)).toEqual({ role: 'user', text: 'Отклонено: «Отправить».', decision: true });
  await settled();
  expect(sends()).toHaveLength(2);
  say('Дальше');
  const last = await sent(3);
  expect(last.text).toBe('Человек отклонил карточку 2.\n\nДальше');
  expect(programs.begin).toHaveBeenLastCalledWith(chat().session, [], expect.anything());
  expect(chat().messages.filter(message => message.decision)).toHaveLength(2);
  await answer(last);
});

it('spends an approval on an answer without Computer Use, and drops one that has run out', async () => {
  say('Разбери почту');
  await answer(await sent(1));
  usable.mockResolvedValueOnce(undefined);
  agent.decided(chat().session!, { ...approval, until: Date.now() + 60_000 });
  const next = await sent(2);
  expect(next.computer).toBeUndefined();
  await answer(next, 'Не вышло.');
  agent.decided(chat().session!, { ...approval, until: Date.now() - 1 });
  await settled();
  expect(sends()).toHaveLength(2);
  expect(chat().messages.at(-1)).toMatchObject({ notice: true, text: expect.stringContaining('Срок разрешения') });
  say('Ещё раз');
  const last = await sent(3);
  expect(last.text).not.toContain(approval.text);
  expect(programs.begin).toHaveBeenLastCalledWith(chat().session, [], expect.anything());
  await answer(last);
});

it('does not go on by itself after «Остановить», even with a list approved meanwhile', async () => {
  say('Разбери почту');
  const first = await sent(1);
  agent.decided(chat().session!, { ...approval, until: Date.now() + 60_000 });
  worker.emit('message', { id: first.id, type: 'progress', text: 'Читаю письмо от Веры и готовлю' });
  await agent.handlers['chat.cancel']!('main');
  worker.emit('message', { id: first.id, type: 'fault', code: 'interrupted' });
  await vi.waitFor(() => expect(chat().busy).toBe(false));
  await settled();
  expect(sends()).toHaveLength(1);
  // What was written stays, marked as unfinished.
  expect(chat().messages.map(message => message.text)).toEqual(['Разбери почту', '_Ответ не закончен._\n\nЧитаю письмо от Веры и', approval.shown]);
  say('Продолжай');
  const next = await sent(2);
  expect(next.text).toBe(approval.text + '\n\nПродолжай');
  expect(programs.begin).toHaveBeenLastCalledWith(chat().session, [], expect.anything());
  await answer(next);
});

it('frees the chat at once when a message is stopped before it leaves', async () => {
  let ready!: (bundle: DesktopBundle) => void;
  usable.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
  say('Разбери почту');
  await agent.handlers['chat.cancel']!('main');
  expect(chat()).toMatchObject({ busy: false, error: 'interrupted' });
  say('Другое');
  const next = await sent(1);
  ready('/Applications/ChatGPT.app');
  await settled();
  // The late check belongs to the stopped message and ends nothing.
  expect(sends()).toHaveLength(1);
  expect(chat().busy).toBe(true);
  expect(next.text).toBe('Другое');
  await answer(next);
});

it('never cuts a decision: what does not fit goes with the next turn', async () => {
  say('Начни');
  const first = await sent(1);
  for (let index = 0; index < 6; index++) agent.decided(chat().session!, { go: true, text: index + ' ' + 'а'.repeat(12_000), shown: 'Разрешено ' + index });
  await answer(first);
  const second = await sent(2);
  expect(second.text.split('\n\n').map(text => text[0])).toEqual(['0', '1', '2', '3', '4']);
  await answer(second, 'Часть сделана.');
  const third = await sent(3);
  expect(third.text[0]).toBe('5');
  await answer(third, 'Всё.');
});

it('forgets the decisions and cards of a removed session', async () => {
  say('Разбери почту');
  await answer(await sent(1));
  const { session: id, generation } = chat();
  await agent.handlers['chat.remove']!({ threadId: 'main', generation, id: id! });
  expect(programs.forget).toHaveBeenCalledExactlyOnceWith(id);
  expect(removed).toHaveBeenCalledExactlyOnceWith(id);
});
