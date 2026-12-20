import { BrowserWindow, session } from 'electron';
import { randomUUID } from 'node:crypto';
import type { CheckWindow } from './company-check';

/**
 * S6-17.3d3: the window «Поток · Проверка». A fresh in-memory session per check: no cookies of the
 * user, no permissions, no downloads, no popups, and no request leaves the application's local origin.
 */
export async function checkWindow(address: string, signal: AbortSignal): Promise<CheckWindow> {
  const origin = new URL(address).origin;
  const profile = session.fromPartition('flow-check-' + randomUUID(), { cache: false });
  profile.setPermissionCheckHandler(() => false);
  profile.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
  profile.setDevicePermissionHandler(() => false);
  profile.on('will-download', event => event.preventDefault());
  profile.webRequest.onBeforeRequest(({ url }, callback) => {
    let allowed = false;
    try { allowed = new URL(url).origin === origin; } catch { /* refuse */ }
    callback({ cancel: !allowed });
  });
  const window = new BrowserWindow({
    title: 'Поток · Проверка', width: 1280, height: 800, show: true,
    webPreferences: { session: profile, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
      devTools: false, disableDialogs: true, navigateOnDragDrop: false, spellcheck: false },
  });
  // Navigation stays on the application's own origin; popups and embedded webviews are refused.
  const contents = window.webContents;
  const local = (event: { preventDefault(): void }, url: string) => {
    try { if (new URL(url).origin !== origin) event.preventDefault(); } catch { event.preventDefault(); }
  };
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => local(event, url));
  contents.on('will-frame-navigate', event => local(event, event.url));
  contents.on('will-redirect', (event, url) => local(event, url));
  contents.on('will-attach-webview', event => event.preventDefault());
  window.on('page-title-updated', event => event.preventDefault());
  const close = () => {
    if (!window.isDestroyed()) window.destroy();
    void profile.clearStorageData().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    await window.loadURL(address);
  } catch (error) { close(); throw error; }
  return {
    async snapshot() {
      if (window.isDestroyed()) throw new Error('Closed check window');
      const image = await window.webContents.capturePage();
      if (image.isEmpty()) throw new Error('Empty check window');
      return image.resize({ width: 1280, quality: 'best' }).toPNG();
    },
    close() { signal.removeEventListener('abort', close); close(); },
  };
}
