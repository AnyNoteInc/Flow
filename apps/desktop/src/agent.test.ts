import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { createRedactor, createSessionLogger } from '@flow/logging';
import type { HostRequest } from '@flow/shared';
import { startAgent } from './agent';

const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork }, app: { isPackaged: false }, shell: {}, dialog: {} }));
vi.mock('./computer', () => ({ monitorComputer: () => ({ handlers: {}, installing: () => false, close: vi.fn() }) }));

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
  const agent = startAgent({ home, config, redactor, logs, publish: vi.fn(), readMemory: () => ({}),
    vault: { put: vi.fn(), resolve: vi.fn(), remove: vi.fn(), drain: vi.fn() } });
  const handlers = agent.handlers;
  const reply = (result: object) => worker.emit('message', { id: commands.at(-1)!.id, ...result });
  const signedIn = { type: 'account', method: 'chatgpt', pending: false };
  try {
    const login = handlers['auth.signIn']!({ method: 'chatgpt' });
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    await expect(handlers['auth.signOut']!()).rejects.toThrow();
    expect(commands.map(c => c.method)).toEqual(['login']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reply(signedIn);
    await login;
    const delayedLogout = handlers['auth.signOut']!();
    const expiredId = commands.at(-1)!.id;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(commands.at(-1)!.method).toBe('status');
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    worker.emit('message', { id: expiredId, type: 'account', method: null, pending: false });
    expect(await agent.status()).toMatchObject({ available: true });
    reply(signedIn);
    await expect(delayedLogout).rejects.toThrow();
    vi.useRealTimers();
    commands.splice(1);
    const logout = handlers['auth.signOut']!();
    await expect(handlers['auth.signOut']!()).rejects.toThrow();
    await expect(handlers['auth.signIn']!({ method: 'chatgpt' })).rejects.toThrow();
    await expect(handlers['chat.new']!()).rejects.toThrow();
    const send = () => handlers['chat.send']!({ threadId: 'main', text: 'basic test' });
    expect(send).toThrow();
    expect(commands.map(c => c.method)).toEqual(['login', 'logout']);
    reply({ type: 'fault', code: 'failed' });
    await expect(logout).rejects.toThrow();
    expect(send()).toBeNull();
    const sent = commands.at(-1)!;
    const cancel = handlers['chat.cancel']!('main');
    reply({ type: 'fault', code: 'timeout' });
    await expect(cancel).rejects.toThrow('остановку');
    worker.emit('message', { id: sent.id, type: 'fault', code: 'interrupted' });
  } finally {
    vi.useRealTimers();
    await agent.close();
    await config.close();
    await logs.close();
    await rm(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
});
