import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserWindow, session } from 'electron';
import { browserProfile, createScreenLock, readScreenshot, saveEvidence, type createPlayback, type OpenReplay } from '@flow/screen';
import type { Storage } from '@flow/db';
import type { RehearsalOptions } from '@flow/engine';
import type { ComputerUseStatus, InboxItem, Verification } from '@flow/shared';
import { isSceneResource, serveScene, shopOrigin, type Scene } from './shop-fixture';

async function isolatedProfile(home: string) {
  const folder = await browserProfile(home);
  try {
    const profile = session.fromPath(folder.path, { cache: false });
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
    profile.setDevicePermissionHandler(() => false);
    profile.on('will-download', event => event.preventDefault());
    profile.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !isSceneResource(url) }));
    profile.protocol.handle('flow', serveScene);
    return {
      profile,
      async close() {
        try {
          profile.protocol.unhandle('flow');
          await profile.closeAllConnections();
          await profile.clearStorageData();
          profile.flushStorageData();
        } finally { await folder.close(); }
      },
    };
  } catch (error) {
    await folder.close();
    throw error;
  }
}

export function replayProfiles(home: string) {
  let current: ReturnType<typeof isolatedProfile> | undefined;
  let closed = false;
  return {
    async acquire() {
      if (closed) throw new Error('Profile provider closed');
      const opened = await (current ??= isolatedProfile(home).catch(error => {
        current = undefined;
        throw error;
      }));
      if (closed) throw new Error('Profile provider closed');
      return opened.profile;
    },
    async close() {
      if (closed) return;
      closed = true;
      const opened = await current?.catch(() => undefined);
      await opened?.close();
    },
  };
}

function createReplayWindow(profile: Electron.Session) {
  const window = new BrowserWindow({
    width: 900, height: 540, useContentSize: true, resizable: false, show: false, skipTaskbar: true,
    webPreferences: {
      session: profile, contextIsolation: true, sandbox: true, nodeIntegration: false,
      javascript: false, devTools: false, webSecurity: true, webviewTag: false, backgroundThrottling: false,
      disableDialogs: true, navigateOnDragDrop: false, spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-redirect', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', event => {
    event.preventDefault();
    window.hide();
  });
  return window;
}

// Only a deterministic view owned by Flow is rendered. No desktop, network,
// external staging site or user-controlled URL enters this replay path.
async function capture(window: BrowserWindow, scene: Scene, signal: AbortSignal) {
  const url = shopOrigin + scene;
  signal.throwIfAborted();
  await window.loadURL(url);
  await delay(110, undefined, { signal });
  return snapshot(window, url, signal);
}

async function snapshot(window: BrowserWindow, url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (window.webContents.getURL() !== url || !isSceneResource(url)) throw new Error('Wrong replay page');
  const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  signal.throwIfAborted();
  if (window.webContents.getURL() !== url || image.isEmpty()) throw new Error('Missing replay image');
  return image.resize({ width: 900, quality: 'best' }).toPNG();
}
function skipped(message: string): Verification { return { mode: 'skipped', message, screenshots: [] }; }

export function createVerification(home: string, db: Storage, replay: boolean, status: () => Promise<ComputerUseStatus>,
  playback: ReturnType<typeof createPlayback>, openReplay: OpenReplay, owner?: () => string | undefined) {
  const withScreen = createScreenLock();
  const profiles = replayProfiles(home);
  async function available() {
    if (!replay || !db.access.application()) return false;
    const current = await status().catch(() => undefined);
    return db.access.application() && current?.simulated && current.reason === 'ready';
  }
  const permission: NonNullable<RehearsalOptions['permission']> = async (run, signal) => {
    if (!await available()) return;
    signal.throwIfAborted();
    const thread = randomUUID();
    const identity = owner?.();
    if (owner && !identity) throw new Error('Missing reviewer');
    const card = db.inbox.create(run.id, {
      kind: 'computer', threadId: thread,
      action: 'Показать проверку оплаты в тестовом окне «Потока»? Будут сохранены два снимка этого окна. Личные вкладки и рабочий стол останутся закрыты.',
    },identity);
    return { thread, card: card.id, digest: card.digest };
  };
  const verify: NonNullable<RehearsalOptions['verify']> = async (run, round, request, signal, workspace, guard) => {
    const allowed = () => replay && db.access.application() && db.inbox.granted(run.id, request.card, request.thread, request.digest);
    if (!allowed()) {
      return skipped('Вы отклонили доступ к окну. Проверка в браузере пропущена.');
    }
    return withScreen(signal, async (): Promise<Verification> => {
      if (!await available()) return skipped('Computer Use недоступен. Проверка в браузере пропущена.');
      const isolated = await profiles.acquire();
      await guard();
      signal.throwIfAborted();
      if (!allowed()) throw new Error('Changed permission');
      const window = createReplayWindow(isolated);
      const close = () => { if (!window.isDestroyed()) window.destroy(); };
      signal.addEventListener('abort', close, { once: true });
      try {
        let current: Scene = 'cart';
        const { before, after } = await playback.play(run.id, request.thread, {
          render(scene) {
            current = scene;
            return capture(window, scene, signal);
          },
          show: () => { window.setSkipTaskbar(false); window.show(); },
          hide: () => { window.hide(); window.setSkipTaskbar(true); },
          snapshot: () => snapshot(window, shopOrigin + current, signal),
        }, (id, thread, emit, disconnected) => openReplay(id, thread, emit, disconnected, workspace), signal);
        signal.throwIfAborted();
        await guard();
        signal.throwIfAborted();
        const screenshots = await saveEvidence(home, run.id, round, { before, after }, signal);
        return { mode: 'replay', message: 'Тестовая запись · Один заказ после повторного нажатия.', screenshots };
      } finally {
        signal.removeEventListener('abort', close);
        close();
      }
    });
  };
  async function preview({ id, key, version, digest }: Pick<InboxItem, 'id' | 'version' | 'digest'> & { key: 'before' | 'after' }) {
    if (!replay) throw new Error('Replay only');
    const item = db.inbox.get(id);
    if (item.version !== version || item.digest !== digest) throw new Error('Changed evidence');
    const data = item.content;
    if (data.kind !== 'change' || data.verification.mode !== 'replay') throw new Error('No screenshot');
    const entry = data.verification.screenshots.find(frame => frame.key === key);
    if (!entry) throw new Error('No such screenshot');
    return readScreenshot(home, item.runId, data.round, entry);
  }
  async function checkEvidence(item: InboxItem) {
    if (item.content.kind !== 'change' || item.content.verification.mode === 'skipped') return;
    for (const frame of item.content.verification.screenshots) {
      await preview({ id: item.id, version: item.version, digest: item.digest, key: frame.key });
    }
  }
  return { permission, verify, preview, checkEvidence, close: profiles.close };
}
