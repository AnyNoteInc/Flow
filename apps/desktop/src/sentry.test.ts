import { EventEmitter } from 'node:events';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';
import { afterEach, expect, it, vi } from 'vitest';
import { startSentry } from './sentry';

const fork = vi.hoisted(() => vi.fn());
const power = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork }, powerMonitor: power }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('drops mismatched responses, limits pending requests and cleans up the worker on shutdown', async () => {
  vi.useFakeTimers();
  const workers: Array<EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }> = [];
  fork.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
    workers.push(child);
    return child;
  });
  const sentry = { read: () => null, save: vi.fn() };
  const logs = { log: vi.fn() };
  const publish = vi.fn();
  const source = startSentry('/sample', { sentry } as unknown as Storage, logs as unknown as SessionLogger, publish, vi.fn());
  const first = workers[0]!;
  first.emit('message', { type: 'sentryPage', id: crypto.randomUUID(), page: { issues: [], next: 'sample:241', more: false } });
  expect(first.kill).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(workers[1]!.kill).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(50_000);
  workers[2]!.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(60_000);
  await source.close();
  expect(workers[3]!.kill).toHaveBeenCalledOnce();
  expect(sentry.save).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(power.off).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(workers).toHaveLength(4);
});
