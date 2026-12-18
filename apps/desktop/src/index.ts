import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain, protocol, session, shell } from 'electron';
import { createConfigService } from '@flow/config';
import { events } from '@flow/shared';
import { requestChannels } from './channels';
import { dispatch, type Handlers } from './gateway';
import { isUiDocument, serveUi, uiResource, uiUrl } from './ui-protocol';

let mainWindow: BrowserWindow | undefined;
const home = resolve(process.env.FLOW_HOME || join(homedir(), '.flow'));
const config = createConfigService(home, () => {
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed() || !isUiDocument(contents.getURL())) return;
  const update = events['config.changed'].safeParse(config.report());
  if (update.success) contents.send('config.changed', update.data);
});

const userData = join(home, 'state', 'electron');
app.setPath('userData', userData);
app.setPath('sessionData', userData);
app.setAppLogsPath(join(home, 'logs', 'processes'));
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  { scheme: 'flow', privileges: { standard: true, secure: true } },
]);

const handlers: Handlers = {
  'auth.status': () => ({ available: false, method: null }),
  'config.report': () => config.report(),
  'config.openFolder': async () => {
    if (!(await lstat(home)).isDirectory()) throw new Error('Недоступная папка «Потока».');
    const failure = await shell.openPath(home);
    if (failure) throw new Error('Не удалось открыть папку «Потока».');
    return null;
  },
};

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

app.whenReady().then(() => {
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
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.once('before-quit', (event) => {
  event.preventDefault();
  void config.close().finally(() => app.quit());
});
