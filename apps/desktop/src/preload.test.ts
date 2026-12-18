import type { FlowApi } from '@flow/shared';
import { describe, expect, it, vi } from 'vitest';
import { requestChannels } from './channels';

const { bridge, renderer } = vi.hoisted(() => ({
  bridge: vi.fn<(_: string, api: FlowApi) => void>(),
  renderer: {
    invoke: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge },
  ipcRenderer: renderer,
}));

await import('./preload');
const exposed = [...bridge.mock.calls];
const api = exposed[0]![1];

function methods(group: object, prefix = ''): string[] {
  return Object.entries(group).flatMap(([key, value]) => typeof value === 'function'
    ? [prefix + key]
    : methods(value, prefix + key + '.'));
}

describe('sandbox preload', () => {
  it('publishes exactly the approved methods and on', () => {
    expect(exposed).toEqual([['flow', api]]);
    expect(methods(api).sort()).toEqual([...requestChannels, 'on'].sort());
  });

  it('does not trust malformed replies', async () => {
    renderer.invoke.mockResolvedValueOnce({ ok: true, value: { unexpected: 'private' } });
    await expect(api.memory.codex.status()).rejects.toThrow(/INVALID_RESPONSE/);
    expect(renderer.invoke).toHaveBeenCalledWith('memory.codex.status');
  });

  it('delivers only validated event data and returns a safe unsubscribe function', () => {
    const callback = vi.fn();
    const unsubscribe = api.on('config.changed', callback);
    const [channel, listener] = renderer.on.mock.calls[0]!;
    const valid = { loaded: [], pending: [], errors: [] };
    expect(channel).toBe('config.changed');
    listener({ sender: renderer }, { ...valid, extra: true });
    listener({ sender: renderer }, valid);
    expect(callback).toHaveBeenCalledExactlyOnceWith(valid);
    expect(unsubscribe()).toBeUndefined();
    expect(renderer.removeListener).toHaveBeenCalledExactlyOnceWith(channel, listener);
  });

  it('rejects an event outside the allowlist', () => {
    // @ts-expect-error A compromised renderer is not bound by TypeScript.
    expect(() => api.on('untrusted', () => {})).toThrow();
  });
});
