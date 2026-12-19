import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { isolateSession, isolateWindow } from './renderer-security';

it('prevents device access and downloads including non-network URLs', () => {
  const device = vi.fn();
  const renderer = Object.assign(new EventEmitter(), {
    protocol: { handle: vi.fn() }, webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: device,
  });
  const blocked = vi.fn();
  isolateSession(renderer as unknown as Electron.Session, blocked);
  const check = renderer.webRequest.onBeforeRequest.mock.calls[0]![0];
  const reply = vi.fn();
  for (const url of ['https://example.invalid/private', 'wss://service.invalid', 'data:text/plain,sample']) {
    check({ url }, reply);
    expect(reply).toHaveBeenLastCalledWith({ cancel: true });
  }
  expect(blocked.mock.calls).toEqual([[], []]);
  const preventDefault = vi.fn();
  renderer.emit('will-download', { preventDefault }, { getURL: () => 'data:text/plain,sample' });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(device.mock.calls[0]![0]({ deviceType: 'usb' })).toBe(false);
});

it('prevents redirects, navigation, webviews and child windows', () => {
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  isolateWindow(contents as unknown as Electron.WebContents);
  expect(contents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' });
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    const preventDefault = vi.fn();
    contents.emit(name, { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
});
