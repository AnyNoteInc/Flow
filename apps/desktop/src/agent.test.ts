import { openStorage } from '@flow/db';
import { toolAuthority } from '@flow/mcp';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { prepareWorkspace } from '@flow/engine';
import { projectWorkspaces } from './project-workspaces';
import { examples } from './repositories';
import { sampleQuestion, type HostRequest } from '@flow/shared';
import { startAgent } from './agent';

const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: false, on: vi.fn(), off: vi.fn() }, shell: {}, dialog: {} }));
vi.mock('./computer', () => ({ computerStatus: () => ({ handlers: {}, usable: async () => undefined, status: vi.fn(async () => ({})), close: vi.fn(), accountChanged: vi.fn() }) }));

it('serializes authentication, blocks sends during logout, and propagates failed cancellation', async () => {
  vi.stubGlobal('QA_REPLAY', true);
  vi.stubGlobal('CODEX_VERSION', 'test');
  const home = await mkdtemp(join(tmpdir(), 'flow-auth-'));
  const config = createConfigService(home, vi.fn());
  const redactor = createRedactor();
  const logs = createSessionLogger(home, { redactor });
  const commands: HostRequest[] = [];
  const worker = Object.assign(new EventEmitter(), {
    postMessage(request: HostRequest) {
      commands.push(request);
      if (request.method === 'shutdown') worker.emit('message', { id: request.id, type: 'ok' });
    },
    kill: vi.fn(),
  });
  fork.mockReturnValue(worker);
  const tools = toolAuthority({ operations: () => ({}), policy: () => 'deny', audit: vi.fn(), current: () => true, sensitive: () => false });
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  const owner = '1'.repeat(64);
  db.chats.bind(owner, { kind: 'design' });
  const agent = startAgent({ home, config, redactor, logs, tools, conversations: { history: db.chats, repo: () => true, disconnect: vi.fn(), targets: () => [], dispatch: vi.fn() }, endpoint: { port: 3050, token: 'a'.repeat(64) }, publish: vi.fn(), readMemory: () => ({}),
    vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() } });
  const handlers = agent.handlers;
  const session = randomUUID();
  const reply = (result: { type: string } & Record<string, unknown>) => worker.emit('message', {
    id: commands.at(-1)!.id, ...(result.type === 'account' ? { session } : {}), ...result,
  });
  const signedIn = { type: 'account', owner, method: 'chatgpt', pending: false, session };
  const logoutAccount = () => handlers['auth.signOut']!({ pendingOnly: false });
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delayedLogin = handlers['auth.signIn']!({ method: 'chatgpt' });
    const delayedId = commands.at(-1)!.id;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(commands.at(-1)!.method).toBe('status');
    worker.emit('message', { id: delayedId, type: 'loginUrl', url: 'https://example.invalid/expired' });
    reply({ type: 'account', method: null, pending: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.at(-1)).toMatchObject({ method: 'logout', pendingOnly: true });
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    reply({ type: 'account', method: null, pending: false });
    await expect(delayedLogin).resolves.toMatchObject({ pending: false, loginError: 'failed' });
    vi.useRealTimers();
    commands.length = 0;
    const login = handlers['auth.signIn']!({ method: 'chatgpt' });
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    await expect(logoutAccount()).rejects.toThrow();
    expect(commands.map(c => c.method)).toEqual(['login']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reply(signedIn);
    await login;
    await expect(handlers['auth.signOut']!({ pendingOnly: true })).resolves.toMatchObject({ available: true });
    expect(commands.map(c => c.method)).toEqual(['login']);
    const delayedLogout = logoutAccount();
    const expiredId = commands.at(-1)!.id;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(commands.at(-1)!.method).toBe('status');
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    worker.emit('message', { id: expiredId, type: 'account', method: null, pending: false, session });
    expect(await agent.status()).toMatchObject({ available: true });
    reply(signedIn);
    await expect(delayedLogout).rejects.toThrow();
    vi.useRealTimers();
    commands.splice(1);
    const logout = logoutAccount();
    await expect(logoutAccount()).rejects.toThrow();
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    await expect(handlers['chat.new']!()).rejects.toThrow();
    const send = () => handlers['chat.send']!({ threadId: 'main', generation: 1, text: 'basic test' });
    expect(send).toThrow();
    expect(commands.map(c => c.method)).toEqual(['login', 'logout']);
    reply({ type: 'fault', code: 'failed' });
    await expect(logout).rejects.toThrow();
    expect(send()).toBeNull();
    const sent = commands.at(-1)!;
    expect(sent).toMatchObject({ session, tools: true, memory: { enabled: false } });
    const remote = randomUUID();
    worker.emit('message', { id: sent.id, type: 'bindTools', session, threadId: remote });
    const active = commands.at(-1)!;
    if (active.method !== 'grantTools' || !active.lease) throw new Error('Missing grant');
    worker.emit('message', { id: sent.id, type: 'bindTools', session, threadId: randomUUID() });
    expect(commands.at(-1)).toMatchObject({ method: 'grantTools', lease: undefined });
    const cancel = handlers['chat.cancel']!('main');
    const { grantToken } = active.lease;
    expect((await tools.respond({ threadId: remote, session, ticket: randomUUID(), grantToken })).type).toBe('refused');
    reply({ type: 'fault', code: 'timeout' });
    await expect(cancel).rejects.toThrow('остановку');
    worker.emit('message', { id: sent.id, type: 'fault', code: 'cancelUnconfirmed' });
    await vi.waitFor(async () => expect(await handlers['chat.state']!('main')).toMatchObject({ busy: false, error: 'cancelUnconfirmed' }));
    worker.emit('message', { ...signedIn, reset: true });
    expect(send).toThrow('Аккаунт изменился');
    expect(await handlers['chat.state']!('main')).toMatchObject({ generation: 2, messages: [] });
  } finally {
    vi.useRealTimers();
    await agent.close();
    db.close();
    await config.close();
    await logs.close();
    await rm(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
});

it('retires pending host requests on shutdown before a late child exit can access the closed database', async () => {
  vi.stubGlobal('QA_REPLAY', true);
  vi.stubGlobal('CODEX_VERSION', 'test');
  const home = await mkdtemp(join(tmpdir(), 'flow-exit-'));
  const config = createConfigService(home, vi.fn());
  const redactor = createRedactor();
  const logs = createSessionLogger(home, { redactor });
  const publish = vi.fn();
  const readMemory = vi.fn(() => ({}));
  let ready = false;
  const session = randomUUID();
  const worker = Object.assign(new EventEmitter(), {
    postMessage(request: HostRequest) {
      if (request.method === 'shutdown') worker.emit('message', { id: request.id, type: 'ok' });
      if (request.method === 'status' && !ready) {
        ready = true;
        worker.emit('message', { id: request.id, type: 'account', method: 'chatgpt', pending: false, session });
      }
    },
    kill: vi.fn(),
  });
  fork.mockReturnValue(worker);
  const agent = startAgent({ home, config, redactor, logs, publish, readMemory,
    vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() } });
  try {
    expect(await agent.status()).toMatchObject({ available: true });
    const pending = agent.status();
    await agent.close();
    expect(worker.kill).toHaveBeenCalledOnce();
    expect(await pending).toMatchObject({ available: false });
    publish.mockClear();
    readMemory.mockClear().mockImplementation(() => { throw new Error('Database closed'); });
    expect(() => worker.emit('exit', 0)).not.toThrow();
    worker.emit('message', { type: 'account', method: 'chatgpt', pending: false, session, reset: true });
    expect(await agent.status()).toMatchObject({ available: false });
    expect(publish).not.toHaveBeenCalled();
    expect(readMemory).not.toHaveBeenCalled();
  } finally {
    await config.close();
    await logs.close();
    await rm(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
});


it('discards a late project answer and exposes failed host cancellation after dispatch', async () => {
  vi.stubGlobal('QA_REPLAY', true);
  vi.stubGlobal('CODEX_VERSION', 'test');
  const home = await mkdtemp(join(tmpdir(), 'flow-question-race-'));
  const config = createConfigService(home, vi.fn());
  const redactor = createRedactor();
  const logs = createSessionLogger(home, { redactor });
  const owner = 'a'.repeat(64);
  const session = randomUUID();
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  const projects = projectWorkspaces(home, db);
  await prepareWorkspace(home, 'workspace');
  const { id, remote } = examples[0]!;
  db.repos.save({ id, remote, defaultBranch: 'main', enabled: true, perimeter: false, source: 'local',
    agents: ['analyst'], setup: '', test: '', links: {}, workflows: [] }, null, db.access.epoch());
  const project = { id, revision: 1, workspace: 'workspace' as const };
  db.chats.bind(owner, { kind: 'question', project });
  let question: HostRequest | undefined;
  const worker = Object.assign(new EventEmitter(), {
    postMessage(request: HostRequest) {
      if (request.method === 'status') worker.emit('message', { type: 'account', id: request.id, session, owner, method: 'chatgpt', pending: false });
      if (request.method === 'question') question = request;
      if (request.method === 'cancel') worker.emit('message', { type: 'fault', id: request.id, code: 'timeout' });
      if (request.method === 'shutdown') worker.emit('message', { id: request.id, type: 'ok' });
    },
    kill: vi.fn(),
  });
  fork.mockReturnValue(worker);
  const agent = startAgent({ home, config, redactor, logs, publish: vi.fn(), readMemory: () => ({}),
    conversations: { projects, history: db.chats, targets: () => [], repo: () => true, disconnect: vi.fn(), dispatch: vi.fn() },
    vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() } });
  try {
    await agent.status();
    const state = () => agent.handlers['chat.state']!('main');
    const { threadId, generation } = await state();
    await agent.handlers['repos.ask']!({ generation, threadId, text: sampleQuestion, project });
    await vi.waitFor(() => expect(question).toBeDefined(), { timeout: 6000 });
    await expect(agent.handlers['chat.cancel']!(threadId)).rejects.toThrow('остановку');
    worker.emit('message', { type: 'question', id: question!.id, answer: {
      text: 'Поздний ответ', references: [{ file: 'src/RefundService.ts', line: 4 }],
    } });
    await vi.waitFor(() => expect(db.repos.stranded()).toEqual([]));
    expect(await state()).toMatchObject({ busy: false, error: 'cancelUnconfirmed', messages: [{ role: 'user' }] });
  } finally {
    await agent.close();
    await projects.close();
    db.close();
    await config.close();
    await logs.close();
    await rm(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
}, 15_000);
