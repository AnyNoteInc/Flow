import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { SessionLogger } from '@flow/logging';
import type { AuthStatus, HostMessage } from '@flow/shared';
import { monitorComputer } from './computer';

const on = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ app: { on, off: vi.fn() }, dialog: {}, shell: {}, systemPreferences: {} }));

it('refreshes status once for observers after a failed install and preserves the actual reason', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  const account: AuthStatus = { available: true, method: 'chatgpt', online: true, mode: 'replay' };
  const publish = vi.fn();
  let fail!: () => void;
  const failure = new Promise<HostMessage>(resolve => { fail = () => resolve({ type: 'fault', code: 'failed' }); });
  let reads = 0;
  const monitor = monitorComputer({ logs: { log: vi.fn() } as unknown as SessionLogger,
    account: () => account, generation: () => 0, refreshAccount: async () => account,
    busy: () => false, publish, invoke: async command => {
      if (command.method === 'computerInstall') return failure;
      reads++;
      return { type: 'computer', id: 'status', plugin: {
        installed: false, enabled: false, blocked: false, mcpReady: false,
      } };
    } });
  try {
    const installation = monitor.handlers['computerUse.install']!();
    await tick();
    const read = monitor.status();
    on.mock.calls[0]![1]();
    fail();
    await expect(installation).rejects.toThrow('Ошибка установки');
    await expect(read).resolves.toMatchObject({ reason: 'missing', canInstall: true });
    expect(publish.mock.calls.map(([state]) => state.reason)).toEqual(['missing']);
    expect(reads).toBe(2);
    expect(monitor.installing()).toBe(false);
  } finally {
    monitor.close();
    vi.unstubAllGlobals();
  }
});
