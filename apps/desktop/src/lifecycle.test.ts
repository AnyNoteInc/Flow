import { mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { acquireProfile, finalize, protectQuit } from './lifecycle';

it('isolates key enrollment and only creates the profile before acquiring the lock', () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-lock-'));
  const app = { setPath: vi.fn(), requestSingleInstanceLock: vi.fn(() => false) };
  try {
    expect(acquireProfile(app, home, false)).toBe(false);
    expect(app.setPath).toHaveBeenCalledWith('userData', join(home, 'state/electron'));
    expect(app.setPath).toHaveBeenCalledWith('sessionData', join(home, 'state/electron'));
    expect(app.setPath).toHaveBeenCalledBefore(app.requestSingleInstanceLock);
    expect(readdirSync(home)).toEqual(['state']);
    acquireProfile(app, home, true);
    expect(app.setPath).toHaveBeenCalledWith('userData', join(home, 'state/electron-enrollment'));
    expect(app.setPath).toHaveBeenCalledWith('sessionData', join(home, 'state/electron-enrollment'));
    const displaced = join(home, 'saved');
    renameSync(join(home, 'state'), displaced);
    symlinkSync(displaced, join(home, 'state'), 'junction');
    expect(() => acquireProfile(app, home, false)).toThrow();
    expect(app.requestSingleInstanceLock).toHaveBeenCalledTimes(2);
  } finally { rmSync(home, { force: true, recursive: true }); }
});

it('absorbs repeated quits while closing, finalizes remaining services after errors and releases exactly once', async () => {
  let release!: () => void;
  const stopped = new Promise<void>(done => { release = done; });
  const close = vi.fn(() => stopped);
  const steps: string[] = [];
  const event = { preventDefault: vi.fn() };
  const failure = vi.fn();
  const quit = vi.fn(() => {
    steps.push('quit');
    shutdown.beforeQuit(event);
  });
  const shutdown = protectQuit(() => finalize([
    [close, () => { throw new Error('offline'); }],
    [() => steps.push('vault')],
    [async () => { steps.push('logs'); throw new Error('disk'); }],
    [() => steps.push('db')],
  ]), quit, failure);
  expect(shutdown.exiting()).toBe(false);
  shutdown.beforeQuit(event);
  shutdown.beforeQuit(event);
  await Promise.resolve();
  expect(shutdown.exiting()).toBe(true);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
  expect(steps).toEqual([]);
  release();
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(failure).toHaveBeenCalledOnce();
  expect(steps).toEqual(['vault', 'logs', 'db', 'quit']);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
});

it('quits after the time limit when a service never finishes closing', async () => {
  vi.useFakeTimers();
  try {
    const quit = vi.fn(), failure = vi.fn();
    const shutdown = protectQuit(() => new Promise<void>(() => {}), quit, failure, 1_000);
    shutdown.beforeQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(999);
    expect(quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
