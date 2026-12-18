import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, protocol, session, shell } from 'electron';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { events, type EventChannel, type FlowEvents } from '@flow/shared';
import { requestChannels } from './channels';
import { dispatch, type Handlers } from './gateway';
import { isUiDocument, serveUi, uiResource, uiUrl } from './ui-protocol';

let mainWindow: BrowserWindow | undefined;
const home = resolve(process.env.FLOW_HOME || join(homedir(), '.flow'));
let storage: Storage | undefined;
let dailyBackup: NodeJS.Timeout | undefined;
let pendingBackup: Promise<void> | undefined;

function publish<E extends EventChannel>(channel: E, payload: FlowEvents[E]) {
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed() || !isUiDocument(contents.getURL())) return;
  const update = events[channel].safeParse(payload);
  if (update.success) contents.send(channel, update.data);
}

const config = createConfigService(home, () => publish('config.changed', config.report()));

const userData = join(home, 'state', 'electron');
app.setPath('userData', userData);
app.setPath('sessionData', userData);
app.setAppLogsPath(join(home, 'logs', 'processes'));
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  { scheme: 'flow', privileges: { standard: true, secure: true } },
]);

function createHandlers(db: Storage): Handlers {
  return {
    'auth.status': () => ({ available: false, method: null }),
    'settings.get': group => db.getSettings(group),
    'settings.set': (...args) => {
      db.setSettings(...args);
      publish('settings.changed', { group: args[0], patch: args[1] });
      return null;
    },
    'config.report': () => config.report(),
    'config.openFolder': async () => {
      if (!(await lstat(home)).isDirectory()) throw new Error('Недоступная папка «Потока».');
      const failure = await shell.openPath(home);
      if (failure) throw new Error('Не удалось открыть папку «Потока».');
      return null;
    },
  };
}

function openWindow() {
  const window = new BrowserWindow({
    title: 'Поток',
    width: 1440,
    height: 960,
    useContentSize: true,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#FBFAFD',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.once('closed', () => { mainWindow = undefined; });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(uiUrl).catch(() => {
    console.error('Не удалось открыть интерфейс «Потока». Проверьте сборку.');
    app.quit();
  });
}

app.whenReady().then(async () => {
  const db = await openStorage(home, {
    migrationsFolder: join(__dirname, 'migrations'),
    nativeBinding: join(__dirname, 'better_sqlite3.node'),
  });
  storage = db;
  const handlers = createHandlers(db);
  dailyBackup = setInterval(() => {
    pendingBackup ??= db.backup()
      .catch(() => console.error('Не удалось создать резервную копию настроек.'))
      .finally(() => { pendingBackup = undefined; });
  }, 24 * 60 * 60 * 1000);
  dailyBackup.unref();
  const renderer = session.defaultSession;
  renderer.protocol.handle('flow', serveUi);
  renderer.setPermissionCheckHandler(() => false);
  renderer.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  renderer.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !uiResource(url) }));

  for (const channel of requestChannels) {
    ipcMain.handle(channel, (event, ...args: unknown[]) =>
      dispatch(event, mainWindow?.webContents, handlers, channel, args));
  }

  openWindow();
  app.on('activate', () => {
    if (!mainWindow) openWindow();
  });
}).catch(() => {
  dialog.showErrorBox('Поток', 'Не удалось подготовить приложение. Проверьте доступ к папке и версию базы данных.');
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.once('before-quit', (event) => {
  event.preventDefault();
  clearInterval(dailyBackup);
  void Promise.allSettled([config.close(), pendingBackup]).then(() => {
    storage?.close();
    app.quit();
  });
});
