import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { teamProtocolVersion, type AgentLease } from '@flow/shared';
import { createAgentHost, replayThreads, startAgentServer, type ThreadRunner } from '../src/index.js';

const events: { event: string; data?: Record<string, unknown> }[] = [];
const logger = { log: (_level: string, event: string, _msg: string, context?: { data?: Record<string, unknown> }) => { events.push({ event, data: context?.data }); } };
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'replay.json'), 'utf8')) as { turns: { duration?: number }[] };
// The stand keeps a thread long enough for two runs to meet; tests need no such wait.
fixture.turns[0]!.duration = 300;
const input = 'Шаг «Сводка агента» процесса «Агент на стенде».';
const request = (screen = false) => ({ protocol: teamProtocolVersion, runId: randomUUID(), executionId: '7', screen });
const thread = (lease: AgentLease, extra: Record<string, unknown> = {}) => ({ kind: 'thread.start', taskId: randomUUID(), lease,
  role: 'analyst', step: 'Сводка агента', model: 'default', prompt: 'Сгруппируй ошибки за ночь.', input, ...extra });
const folders: string[] = [];
afterEach(() => {
  events.length = 0;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function blocking(): ThreadRunner & { started: number; finish(): void } {
  const waiting: (() => void)[] = [];
  return {
    started: 0,
    async run(_task, signal) {
      this.started++;
      await new Promise<void>((resolve, reject) => {
        waiting.push(resolve);
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return { threadId: randomUUID(), report: 'Готово' };
    },
    finish() { for (const done of waiting.splice(0)) done(); },
  };
}
function host(options: Partial<Parameters<typeof createAgentHost>[0]> = {}) {
  return createAgentHost({ hostId: 'stand-agent', slots: 2, computerUse: true, platform: 'darwin', codexVersion: '0.179.0',
    mode: 'replay', leaseMs: 60_000, runner: blocking(), logger, ...options });
}

describe('agent host', () => {
  it('never grants more leases than slots and reuses a released slot', () => {
    const agents = host();
    const first = agents.acquire(request());
    const second = agents.acquire(request());
    expect([first.slot, second.slot]).toEqual([0, 1]);
    expect(() => agents.acquire(request())).toThrow(expect.objectContaining({ status: 429 }));
    expect(agents.status().slots).toEqual({ busy: 2, total: 2 });
    expect(agents.release(first.leaseId)).toBe(true);
    expect(agents.release(first.leaseId)).toBe(false);
    expect(agents.acquire(request()).slot).toBe(0);
    const granted = events.filter(item => item.event === 'agent.lease.granted').map(item => item.data!.busy as number);
    expect(Math.max(...granted)).toBeLessThanOrEqual(2);
    agents.close();
  });

  it('gives the screen to one run at a time and only with computer use', () => {
    const agents = host({ slots: 3 });
    const screen = agents.acquire(request(true));
    expect(agents.status().screen).toBe(screen.runId);
    expect(() => agents.acquire(request(true))).toThrow(expect.objectContaining({ status: 423 }));
    expect(agents.acquire(request(false)).screen).toBe(false);
    agents.release(screen.leaseId);
    expect(agents.acquire(request(true)).screen).toBe(true);
    agents.close();
    const linux = host({ platform: 'linux', computerUse: false });
    expect(() => linux.acquire(request(true))).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => host({ platform: 'linux', computerUse: true })).toThrow();
    linux.close();
  });

  it('runs one thread per lease and only for the lease as granted', async () => {
    const runner = blocking();
    const agents = host({ runner });
    const lease = agents.acquire(request());
    const running = agents.perform(thread(lease));
    await expect(agents.perform(thread(lease))).rejects.toMatchObject({ status: 409 });
    await expect(agents.perform(thread({ ...lease, slot: 1 }))).rejects.toMatchObject({ status: 409 });
    await expect(agents.perform(thread({ ...lease, leaseId: randomUUID() }))).rejects.toMatchObject({ status: 404 });
    await expect(agents.perform({ ...thread(lease), cwd: '/etc' })).rejects.toThrow();
    runner.finish();
    await expect(running).resolves.toMatchObject({ outcome: 'done', report: 'Готово' });
    expect((await agents.perform({ kind: 'worktree.prepare', taskId: randomUUID(), lease, repository: 'billing', base: 'main' })).outcome)
      .toBe('failed');
    agents.close();
  });

  it('interrupts a thread when asked, when the caller leaves, and when the lease expires', async () => {
    let time = Date.parse('2026-12-19T10:00:00Z');
    const agents = host({ leaseMs: 50, now: () => time });
    const lease = agents.acquire(request());
    const task = thread(lease);
    const running = agents.perform(task);
    await Promise.resolve();
    expect(await agents.perform({ kind: 'thread.interrupt', taskId: randomUUID(), lease, target: task.taskId }))
      .toMatchObject({ outcome: 'interrupted' });
    expect(await running).toMatchObject({ outcome: 'interrupted' });

    const caller = new AbortController();
    const left = agents.perform(thread(lease), caller.signal);
    caller.abort();
    expect(await left).toMatchObject({ outcome: 'interrupted' });

    const expiring = agents.perform(thread(lease));
    expect(await expiring).toMatchObject({ outcome: 'expired' });
    expect(agents.status().slots.busy).toBe(0);
    const late = agents.acquire(request());
    time += 60;
    await expect(agents.perform(thread(late))).rejects.toMatchObject({ status: 410 });
    agents.close();
  });

  it('takes back a lease that never started a thread, and keeps the slot until a stopped thread has ended', async () => {
    const idle = host({ slots: 1, idleMs: 20 });
    const lost = idle.acquire(request());
    await expect.poll(() => idle.status().slots.busy).toBe(0);
    expect(idle.release(lost.leaseId)).toBe(false);
    expect(events.some(item => item.event === 'agent.lease.idle')).toBe(true);
    idle.close();

    let finish!: () => void;
    const slow: ThreadRunner = {
      // Like a live thread that needs a moment to wind down after the interrupt.
      run: (_task, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { finish = () => reject(new Error('stopped')); }, { once: true });
      }),
    };
    const agents = host({ slots: 1, runner: slow });
    const lease = agents.acquire(request(true));
    const running = agents.perform(thread(lease));
    await Promise.resolve();
    expect(agents.release(lease.leaseId)).toBe(true);
    expect(agents.status()).toMatchObject({ slots: { busy: 1 }, screen: lease.runId });
    expect(() => agents.acquire(request())).toThrow(expect.objectContaining({ status: 429 }));
    await expect(agents.perform(thread(lease))).rejects.toMatchObject({ status: 404 });
    finish();
    expect(await running).toMatchObject({ outcome: 'interrupted' });
    expect(agents.status()).toMatchObject({ slots: { busy: 0 }, screen: null });
    agents.close();
  });

  it('serves the recorded thread over HTTP with the core token only', async () => {
    const home = mkdtempSync(join(tmpdir(), 'flow-agent-'));
    folders.push(home);
    const token = 'a'.repeat(48);
    const agents = host({ slots: 1, computerUse: false, platform: 'linux',
      runner: replayThreads({ home, cwd: home, version: '0.179.0', fixture }) });
    const server = await startAgentServer({ host: agents, token, logger, listen: { host: '127.0.0.1', port: 0 } });
    const url = 'http://127.0.0.1:' + server.port;
    const call = (path: string, body?: unknown, secret = token, method = body === undefined ? 'GET' : 'POST') =>
      fetch(url + path, { method, headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      expect((await fetch(url + '/v1/health')).status).toBe(200);
      expect((await call('/v1/hello', undefined, 'b'.repeat(48))).status).toBe(401);
      expect(await (await call('/v1/hello')).json()).toMatchObject({ hostId: 'stand-agent', mode: 'replay', computerUse: false, slots: 1 });
      const lease = await (await call('/v1/leases', request())).json() as AgentLease;
      expect((await call('/v1/leases', request())).status).toBe(429);
      expect((await call('/v1/leases', { ...request(), screen: true })).status).toBe(409);
      const done = await call('/v1/tasks', thread(lease));
      expect(await done.json()).toMatchObject({ outcome: 'done',
        report: 'Тестовые ошибки сгруппированы: две повторяют сбой оплаты, одна связана с таймаутом корзины.' });
      const unknown = await call('/v1/tasks', thread(lease, { input: 'Другой шаг.' }));
      expect(await unknown.json()).toMatchObject({ outcome: 'failed' });
      expect((await call('/v1/leases/' + lease.leaseId, undefined, token, 'DELETE')).status).toBe(204);
      expect((await call('/v1/leases/' + lease.leaseId, undefined, token, 'DELETE')).status).toBe(404);
      expect((await call('/v1/leases', { ...request(), extra: 1 })).status).toBe(400);
      expect(events.some(item => JSON.stringify(item).includes(token))).toBe(false);
    } finally { await server.close(); }
  });
});
