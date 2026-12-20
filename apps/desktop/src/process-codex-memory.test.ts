import { expect, it, vi } from 'vitest';
import type { HostMessage } from '@flow/shared';
import { processCodexMemory } from './process-codex-memory';

function setup(reply: (method: string) => HostMessage, live = true) {
  const audit = vi.fn();
  const open = vi.fn(async () => {});
  const confirm = vi.fn(async () => true);
  const invoke = vi.fn(async (command: { method: string }) => reply(command.method));
  const handlers = processCodexMemory({ live, invoke, open, confirm, audit, online: () => true });
  const call = (channel: string) => ((handlers as Record<string, unknown>)[channel] as () => Promise<unknown>)();
  return { audit, open, confirm, invoke, call };
}

it('signs in, out and resets the process profile only through codex-host, and audits each completed change', async () => {
  const context = setup(method => method === 'runsLogin' ? { id: 'x', type: 'loginUrl', url: 'https://auth.openai.com/x' } :
    method === 'runsStatus' ? { id: 'x', type: 'runsAccount', state: 'ready' } : { id: 'x', type: 'ok' });
  expect(await context.call('memory.processes.status')).toEqual({ account: 'ready' });
  await context.call('memory.processes.login');
  expect(context.open).toHaveBeenCalledWith('https://auth.openai.com/x');
  await context.call('memory.processes.logout');
  await context.call('memory.processes.reset');
  context.confirm.mockResolvedValueOnce(false);
  await context.call('memory.processes.reset');
  expect(context.invoke.mock.calls.map(([command]) => command.method))
    .toEqual(['runsStatus', 'runsLogin', 'runsLogout', 'runsReset']);
  expect(context.audit.mock.calls).toEqual([['memory.processes.login'], ['memory.processes.logout'], ['memory.processes.reset']]);
});

it('cancels a sign-in whose page did not open and audits nothing that failed', async () => {
  const context = setup(method => method === 'runsLogin' ? { id: 'x', type: 'loginUrl', url: 'https://auth.openai.com/x' } :
    method === 'runsReset' ? { id: 'x', type: 'fault', code: 'busy' } : { id: 'x', type: 'ok' });
  context.open.mockRejectedValueOnce(new Error('blocked'));
  await expect(context.call('memory.processes.login')).rejects.toThrow();
  expect(context.invoke).toHaveBeenLastCalledWith({ method: 'runsLogout' });
  await expect(context.call('memory.processes.reset')).rejects.toThrow();
  expect(context.audit).not.toHaveBeenCalled();
});

it('offers no process profile in recorded or check modes', async () => {
  const context = setup(() => ({ id: 'x', type: 'ok' }), false);
  expect(await context.call('memory.processes.status')).toEqual({ account: 'unavailable' });
  await expect(context.call('memory.processes.login')).rejects.toThrow();
  await expect(context.call('memory.processes.reset')).rejects.toThrow();
  expect(context.invoke).not.toHaveBeenCalled();
});

it('audits a process memory switch only when a publication changes it', async () => {
  const { memorySwitch } = await import('./deployments');
  expect(memorySwitch(undefined, {})).toBeUndefined();
  expect(memorySwitch(undefined, { memory: false })).toBe('memory.process.off');
  expect(memorySwitch({}, { memory: false })).toBe('memory.process.off');
  expect(memorySwitch({ memory: false }, {})).toBe('memory.process.on');
  expect(memorySwitch({ memory: false }, { memory: true })).toBe('memory.process.on');
  expect(memorySwitch({ memory: false }, { memory: false })).toBeUndefined();
  expect(memorySwitch({ memory: true }, {})).toBeUndefined();
});
