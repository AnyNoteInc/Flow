import { describe, expect, it, vi } from 'vitest';
import type { AuthStatus, DesktopBundle } from '@flow/shared';
import { computerStatus } from './computer';

const openExternal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('electron', () => ({ shell: { openExternal } }));

const bundle: DesktopBundle = '/Applications/ChatGPT.app';
const signedIn: AuthStatus = { available: true, method: 'chatgpt', online: true, mode: 'live' };
function fixture(account: AuthStatus = signedIn) {
  const state = { account, enabled: true, time: 1_000_000 };
  const find = vi.fn(async (): Promise<Awaited<ReturnType<Parameters<typeof computerStatus>[0]['runtime']['find']>>> => ({ bundle, version: '26.1' }));
  const start = vi.fn(async () => true), publish = vi.fn(), log = vi.fn();
  const computer = computerStatus({ account: () => state.account, refreshAccount: async () => state.account, enabled: () => state.enabled,
    runtime: { find }, start, publish, log, now: () => state.time });
  return { state, find, start, publish, log, computer };
}

describe('the state of Computer Use (S8-08)', () => {
  it.each<[Partial<AuthStatus>, string]>([
    [{ online: false, available: false, method: null }, 'offline'], [{ available: false, method: null }, 'signedOut'],
    [{ method: 'apiKey' }, 'apiKey'], [{ provider: 'internal' }, 'apiKey'], [{ mode: 'smoke' }, 'off'],
  ])('says why it is unavailable without looking for the runtime (%j)', async (change, reason) => {
    const { computer, find } = fixture({ ...signedIn, ...change });
    await expect(computer.status()).resolves.toEqual({ reason, simulated: false });
    await expect(computer.usable()).resolves.toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });
  it.each([['platform', 'unsupported'], ['app', 'app'], ['runtime', 'runtime'], ['signature', 'signature']] as const)(
    'names what is missing in the application (%s)', async (missing, reason) => {
      const { computer, find, start } = fixture();
      find.mockResolvedValue(missing);
      await expect(computer.status()).resolves.toEqual({ reason, simulated: false });
      expect(start).not.toHaveBeenCalled();
    });
  it('starts the runtime once per version, shares a check, and reports each state once', async () => {
    const { computer, find, start, publish, log } = fixture();
    await expect(Promise.all([computer.status(), computer.usable()])).resolves.toEqual([{ reason: 'ready', simulated: false, version: '26.1' }, bundle]);
    await computer.status();
    expect(start).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    find.mockResolvedValue({ bundle, version: '26.2' });
    await expect(computer.status()).resolves.toMatchObject({ version: '26.2' });
    expect(start).toHaveBeenCalledTimes(2);
  });
  it('tries a runtime that did not start again after a while or when the person asks', async () => {
    const { computer, start, state } = fixture();
    start.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('timeout'));
    await expect(computer.status()).resolves.toMatchObject({ reason: 'failed' });
    await expect(computer.usable()).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    state.time += 6 * 60_000;
    await expect(computer.status()).resolves.toMatchObject({ reason: 'failed' });
    await expect(computer.handlers['computerUse.check']!()).resolves.toMatchObject({ reason: 'ready' });
    expect(start).toHaveBeenCalledTimes(3);
  });
  it('is not ready any more once it did not start in a chat, until it is checked again', async () => {
    const { computer, start } = fixture();
    await expect(computer.status()).resolves.toMatchObject({ reason: 'ready' });
    computer.lost();
    await expect(computer.status()).resolves.toMatchObject({ reason: 'failed' });
    await expect(computer.usable()).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    await expect(computer.handlers['computerUse.check']!()).resolves.toMatchObject({ reason: 'ready' });
  });
  it('follows a sign-in and a sign-out by itself, also while a check of the account before is running', async () => {
    const { computer, state, start, publish } = fixture({ ...signedIn, available: false, method: null });
    await computer.accountChanged();
    expect(publish).toHaveBeenLastCalledWith({ reason: 'signedOut', simulated: false });
    let finish: (ready: boolean) => void = () => {};
    start.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    state.account = signedIn;
    const signed = computer.accountChanged();
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    state.account = { ...signedIn, available: false, method: null };
    const left = computer.accountChanged();
    finish(true);
    await Promise.all([signed, left]);
    expect(publish).toHaveBeenLastCalledWith({ reason: 'signedOut', simulated: false });
  });
  it('is off when the person switched work in programs off, and starts nothing', async () => {
    const { computer, state, start, find } = fixture();
    state.enabled = false;
    await expect(computer.status()).resolves.toEqual({ reason: 'off', simulated: false });
    expect(find).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
  it('turns on in the training profile by the button and never names a real application', async () => {
    const { computer, find } = fixture({ ...signedIn, mode: 'replay' });
    await expect(computer.status()).resolves.toEqual({ reason: 'app', simulated: true });
    await expect(computer.handlers['computerUse.check']!()).resolves.toEqual({ reason: 'ready', simulated: true });
    await expect(computer.usable()).resolves.toBeUndefined();
    await computer.handlers['computerUse.openSettings']!('screen');
    expect(find).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });
});
