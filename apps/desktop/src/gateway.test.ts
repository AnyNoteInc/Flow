import { describe, expect, it, vi } from 'vitest';
import { ipcFailure, Refusal } from '@flow/shared';
import { dispatch } from './gateway';
import { uiUrl } from './ui-protocol';

const sender = { mainFrame: { url: uiUrl + '#/inbox' } };
const caller = { sender, senderFrame: sender.mainFrame };
const status = { available: false, method: null };

describe('IPC gateway', () => {
  it('accepts a valid request from the active hash route', async () => {
    const result = await dispatch(caller, sender, { 'auth.status': () => status }, 'auth.status', []);
    expect(result).toEqual({ ok: true, value: status });
  });

  it.each([
    { ...caller, sender: { ...sender } },
    { ...caller, senderFrame: null },
    { ...caller, senderFrame: { ...sender.mainFrame } },
  ])('rejects a foreign window, detached frame or child frame', async (event) => {
    const handler = vi.fn(() => status);
    const result = await dispatch(event, sender, { 'auth.status': handler }, 'auth.status', []);
    expect(result).toEqual(ipcFailure('FORBIDDEN'));
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([uiUrl + '.html', uiUrl + '?q=1', 'https://ui/index.html', 'flow://ui.evil/index.html'])(
    'rejects unexpected documents, including with the right webContents (%s)', async (url) => {
      const mainFrame = { url };
      const redirected = { mainFrame };
      const result = await dispatch({ sender: redirected, senderFrame: mainFrame },
        redirected, {}, 'auth.status', []);
      expect(result).toEqual(ipcFailure('FORBIDDEN'));
    },
  );

  it('rejects malformed arguments before calling any handler', async () => {
    const handler = vi.fn(() => status);
    const result = await dispatch(caller, sender, { 'auth.signIn': handler }, 'auth.signIn',
      [{ method: 'chatgpt', unexpected: 'untrusted' }]);
    expect(result).toEqual(ipcFailure('INVALID_REQUEST'));
    expect(handler).not.toHaveBeenCalled();
  });

  it('never accepts a folder from the renderer', async () => {
    const handler = vi.fn(() => null);
    const result = await dispatch(caller, sender, { 'config.openFolder': handler },
      'config.openFolder', ['/other']);
    expect(result).toEqual(ipcFailure('INVALID_REQUEST'));
    expect(handler).not.toHaveBeenCalled();
  });

  it('fails closed for future channels', async () => {
    const result = await dispatch(caller, sender, {}, 'computerUse.check', []);
    expect(result).toEqual(ipcFailure('NOT_IMPLEMENTED'));
  });

  it('names a refusal the person can act on', async () => {
    const refusing = { 'auth.status': () => { throw new Refusal('CONFLICT'); } };
    expect(await dispatch(caller, sender, refusing, 'auth.status', [])).toEqual(ipcFailure('CONFLICT'));
  });

  it('discards extra response properties and internal error details', async () => {
    const invalid = { 'auth.status': () => ({ ...status, unexpected: true }) };
    const broken = { 'auth.status': () => { throw new Error('internal-only details'); } };
    expect(await dispatch(caller, sender, invalid, 'auth.status', []))
      .toEqual(ipcFailure('INVALID_RESPONSE'));
    expect(await dispatch(caller, sender, broken, 'auth.status', []))
      .toEqual(ipcFailure('INTERNAL_ERROR'));
  });
});

it('blocks a foreign frame and forged address before a decision', async () => {
  const handler = vi.fn((): { result: 'applied' } => ({ result: 'applied' }));
  const input = { generation: 1, id: crypto.randomUUID(), version: 1, digest: 'a'.repeat(64), decision: 'approve' };
  const check = (source: typeof caller, value: object) => dispatch(source, sender, { 'inbox.decideTool': handler },
    'inbox.decideTool', [value]);
  expect(await check({ sender, senderFrame: { ...sender.mainFrame } }, input)).toEqual(ipcFailure('FORBIDDEN'));
  expect(await check(caller, { ...input, recipient: 'other@demo.invalid' })).toEqual(ipcFailure('INVALID_REQUEST'));
  expect(handler).not.toHaveBeenCalled();
  expect(await check(caller, input)).toEqual({ ok: true, value: { result: 'applied' } });
});
