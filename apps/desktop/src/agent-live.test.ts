import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor, createSessionLogger } from '@flow/logging';
import type { ChatState, HostRequest, SettingsValues } from '@flow/shared';
import { startAgent } from './agent';

// S6-17.3e1: the session of the signed-in employee outside the test profile.
const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: true, on: vi.fn(), off: vi.fn() }, shell: {}, dialog: {} }));
vi.mock('./computer', () => ({ computerStatus: () => ({ handlers: {}, usable: async () => '/Applications/ChatGPT.app', status: vi.fn(async () => ({})), close: vi.fn() }) }));

const user = '1'.repeat(64);
let home: string, db: Storage, agent: ReturnType<typeof startAgent>, worker: EventEmitter & { kill(): void; postMessage(request: HostRequest): void };
let config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>;
let redactor: ReturnType<typeof createRedactor>;
const commands: HostRequest[] = [], disconnect = vi.fn(), before = process.resourcesPath;
let session: string, plan: { managed?: true }, settings: SettingsValues;
const account = (owner = user) => ({ type: 'account', owner, method: 'chatgpt', pending: false, session, ...plan });

beforeEach(async () => {
  vi.stubGlobal('QA_REPLAY', false);
  vi.stubGlobal('CODEX_VERSION', 'test');
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-agent-live-')));
  mkdirSync(join(home, 'app', 'codex', 'bin'), { recursive: true });
  for (const name of ['codex', 'codex.exe']) writeFileSync(join(home, 'app', 'codex', 'bin', name), '');
  Object.defineProperty(process, 'resourcesPath', { value: join(home, 'app'), configurable: true });
  config = createConfigService(home, vi.fn());
  redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  commands.length = 0;
  disconnect.mockReset();
  session = randomUUID();
  plan = {};
  settings = {};
  worker = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage(request: HostRequest) {
    commands.push(request);
    if (request.method === 'shutdown') worker.emit('message', { id: request.id, type: 'ok' });
    if (request.method === 'status') worker.emit('message', { ...account(), id: request.id });
  } });
  fork.mockReturnValue(worker);
  agent = startAgent({ home, config, redactor, logs, publish: vi.fn(), readMemory: () => settings, vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() },
    conversations: { history: db.chats, repo: () => false, kinds: ['personal', 'process'], disconnect, targets: () => [], dispatch: vi.fn() } });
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

it('gives the notes an owner with a company plan too, and leaves the memory of Codex to the personal plan', async () => {
  settings = { memoryEnabled: true };
  const uses = () => /use_memories = (\w+)/.exec(readFileSync(join(home, 'state', 'codex', 'config.toml'), 'utf8'))![1];
  const claimed = () => existsSync(join(home, 'state', 'codex-profile', 'memory-owner'));
  plan = { managed: true };
  expect(await agent.status()).toMatchObject({ available: true, memoryAccess: 'managed' });
  expect(agent.owner()).toBe(user);
  expect(chat()).toMatchObject({ memoryAvailable: false, memoryEnabled: false, route: { kind: 'personal' } });
  expect([uses(), claimed()]).toEqual(['false', false]);
  // The same person signs in to the personal plan and back: one owner, another state of the memory of Codex.
  worker.emit('message', { ...account(), managed: undefined, reset: true });
  expect(agent.owner()).toBe(user);
  expect(chat()).toMatchObject({ memoryAvailable: true, memoryEnabled: true });
  expect([uses(), claimed()]).toEqual(['true', true]);
  worker.emit('message', { ...account(), reset: true });
  expect(chat()).toMatchObject({ memoryAvailable: false, memoryEnabled: false });
  expect(uses()).toBe('false');
});

it('knows the signed-in employee as the owner, and nobody before sign-in or after another account appears', async () => {
  expect(agent.owner()).toBeUndefined();
  await agent.status();
  const { generation, route } = chat();
  expect(agent.owner()).toBe(user);
  expect(agent.owner(generation)).toBe(user);
  expect(route).toEqual({ kind: 'personal' });
  disconnect.mockClear();
  worker.emit('message', account('2'.repeat(64)));
  expect(agent.owner(generation)).toBeUndefined();
  expect(disconnect).toHaveBeenCalled();
  worker.emit('message', { type: 'account', method: null, pending: false, session });
  expect(agent.owner()).toBeUndefined();
});

it('keeps routes not offered by the profile out of the live chat', async () => {
  await agent.status();
  const { generation } = chat();
  for (const kind of ['question', 'design', 'watch', 'mcp'] as const)
    await expect(agent.handlers['chat.route']!({ threadId: 'main', generation, route: { kind } })).rejects.toThrow('Unavailable route');
  expect(await agent.personalNotes(generation)).toEqual([]);
  expect(commands.some(command => command.method === 'personalNotes')).toBe(false);
});

it.skipIf(process.platform !== 'darwin').each(['ok', 'exchange', 'replaced', 'secret', 'session', 'owner', 'thread', 'run', 'cancel', 'unchecked'])(
  'checks private mail against the active vault and the pending job (%s)', async mode => {
    await agent.status();
    const preview = 'Уточнить поставку белых конвертов в четверг.';
    const permitted = mode === 'ok' || mode === 'exchange';
    const exchange = mode === 'exchange' || mode === 'replaced';
    const task = { runId: randomUUID(), threadId: randomUUID(), model: 'default',
      ...exchange && { exchange: [{ date: '2026-12-20 09:00', sender: 'Вера', subject: 'Поставка',
        preview: mode === 'replaced' ? 'Проверить бумаги.' : preview }] },
      since: '2026-12-20T06:00:00Z', until: '2026-12-21T06:00:00Z' };
    const control = new AbortController();
    const pending = agent.computerMail(task, control.signal, () => true);
    await vi.waitFor(() => expect(commands.at(-1)!.method).toBe('computerMail'));
    const sent = commands.at(-1)!;
    expect('computer' in sent && sent.computer).toBe(exchange ? false : '/Applications/ChatGPT.app');
    const nonce = randomUUID();
    // This value has no lexical sign of being a secret and was only added after the request started.
    if (mode === 'secret') redactor.protect('белых конвертов');
    if (mode === 'cancel') control.abort();
    if (mode === 'owner') worker.emit('message', account('2'.repeat(64)));
    if (mode !== 'unchecked') {
      worker.emit('message', { id: sent.id, type: 'checkMail', owner: user, nonce,
        session: mode === 'session' ? randomUUID() : session, runId: mode === 'run' ? randomUUID() : task.runId,
        threadId: mode === 'thread' ? randomUUID() : task.threadId, rows: [{ id: '1', subject: 'Поставка', preview }] });
      expect(commands.at(-1)).toMatchObject({ method: 'mailChecked', nonce, id: sent.id, allowed: permitted });
    }
    worker.emit('message', { id: sent.id, type: 'computerMail', answer: { complete: false, threadId: randomUUID(),
      items: [{ date: '2026-12-20 09:00', sender: 'Вера', subject: 'Поставка', summary: 'Сверить срок.' }] } });
    if (permitted) await expect(pending).resolves.toMatchObject({ complete: false });
    else await expect(pending).rejects.toThrow();
    expect(JSON.stringify(commands.filter(c => !exchange || c.method !== 'computerMail'))).not.toContain('конвертов');
    expect(JSON.stringify(chat())).not.toContain('конвертов');
    for (const command of commands) if (command.method === 'cancel') worker.emit('message', { id: command.id, type: 'ok' });
  });
