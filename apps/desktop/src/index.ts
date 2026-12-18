import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, session, shell } from 'electron';
import { createConfigService, smokeHome } from '@flow/config';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { openStorage, type Storage } from '@flow/db';
import { events, type EventChannel, type FlowEvents } from '@flow/shared';
import { enrollApiKey } from './enroll';
import { createProcesses } from './processes';
import { startEngine } from './engine';
import { startMcp } from './mcp';
import { startAgent } from './agent';
import { createSystemVault, type Vault } from './secrets';
import { requestChannels } from './channels';
import { dispatch, type Handlers } from './gateway';
import { consumeTestProfile } from './test-profile';
import { updates } from './updates';
import { isUiDocument, serveUi, uiResource, uiUrl } from './ui-protocol';

declare const UPDATE_BASE_URL: string;
declare const QA_REPLAY: boolean;

let mainWindow: BrowserWindow | undefined;
const testHome = QA_REPLAY ? consumeTestProfile(process.env.FLOW_HOME, process.env.FLOW_TEST_RUN) : undefined;
if (QA_REPLAY && (!testHome || process.argv.includes('--store-api-key'))) process.exit(1);
delete process.env.FLOW_TEST_RUN;
const base = testHome ?? resolve(process.env.FLOW_HOME || join(homedir(), '.flow'));
const home = !app.isPackaged && process.env.FLOW_CODEX_MODE === 'smoke' ? smokeHome(base) : base;
let storage: Storage | undefined;
let processes: Awaited<ReturnType<typeof createProcesses>> | undefined;
let engine: ReturnType<typeof startEngine> | undefined;
let agent: ReturnType<typeof startAgent> | undefined;
let gateway: Awaited<ReturnType<typeof startMcp>> | undefined;
let dailyBackup: NodeJS.Timeout | undefined;
let pendingBackup: Promise<void> | undefined;

function publish<E extends EventChannel>(channel: E, payload: FlowEvents[E]) {
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed() || !isUiDocument(contents.getURL())) return;
  const update = events[channel].safeParse(payload);
  if (!update.success) return;
  try { contents.send(channel, update.data); }
  catch { /* The window can close during dispatch. State is refreshed on mount. */ }
}

const config = createConfigService(home, () => {
  const report = config.report();
  try { agent?.rebuild(); } catch {
    logs.log('error', 'profile.failed', 'Не удалось обновить профиль Codex');
    report.errors.push({ path: 'state/codex', message: 'Не удалось обновить профиль Codex.' });
  }
  processes?.configChanged();
  publish('config.changed', report);
  logs.log(report.errors.length ? 'warn' : 'info', 'config.changed', 'Файлы настроек изменились', {
    data: { loaded: report.loaded.length, pending: report.pending.length, errors: report.errors.length },
  });
});
const redactor = createRedactor();
const bindings = QA_REPLAY ? resolve(__dirname, '../../native') : app.isPackaged ? join(process.resourcesPath, 'native') : __dirname;
const unavailable = async (): Promise<never> => { throw new Error('Хранилище недоступно в тестовой сборке.'); };
const vault: Vault = QA_REPLAY ? { put: unavailable, resolve: unavailable, remove: unavailable, drain: async () => {} } :
  createSystemVault(home, safeStorage, redactor, join(bindings, 'keyring.node'));
const logs = createSessionLogger(home, {
  redactor,
  deferRetention: true,
  onLine: line => {
    publish('log.append', line);
    if (line.run) publish('run.log', { ...line, run: line.run });
  },
  onError: () => console.error('Не удалось записать или обработать журнал.'),
});
logs.log('info', 'core.start', 'Ядро «Потока» запущено');

const userData = join(home, 'state', 'electron');
app.setPath('userData', userData);
app.setPath('sessionData', userData);
if (!process.argv.includes('--store-api-key')) {
  if (!app.requestSingleInstanceLock()) app.exit(0);
  app.on('second-instance', () => {
    if (!mainWindow && storage) openWindow();
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
}
app.setAppLogsPath(join(home, 'logs', 'processes'));
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  { scheme: 'flow', privileges: { standard: true, secure: true } },
]);

function createHandlers(db: Storage): Handlers {
  return {
    ...updates(app.getVersion(), app.isPackaged ? UPDATE_BASE_URL : '', () => db.getSettings('updates').updateChannel ?? 'pilot'),
    'engine.status': () => engine!.status(),
    'logs.list': filter => logs.list(filter),
    'logs.query': filter => logs.query(filter),
    'settings.get': group => db.getSettings(group),
    'settings.set': async (...args) => {
      if (args[0] === 'memory' && agent) await agent.saveMemory(args[1], () => db.setSettings(...args));
      else if (args[0] === 'codex' && engine && processes) {
        const target = engine;
        const next = args[1].slots;
        if (next === undefined) throw new Error('Missing limit');
        await processes.resize(next, () => target.resize(next, () => db.setSettings(...args)));
      } else db.setSettings(...args);
      if (args[0] === 'data') logs.configure(args[1]);
      logs.log('info', 'settings.changed', 'Настройки сохранены', {
        data: { group: args[0], fields: Object.keys(args[1]) },
      });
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
      devTools: !app.isPackaged && !QA_REPLAY,
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.once('closed', () => {
    mainWindow = undefined;
    processes?.screenClosed();
  });
  window.once('ready-to-show', () => {
    window.show();
    logs.log('info', 'window.ready', 'Главное окно открыто');
  });
  void window.loadURL(uiUrl).catch(() => {
    console.error('Не удалось открыть интерфейс «Потока». Проверьте сборку.');
    app.quit();
  });
}

app.whenReady().then(async () => {
  if (process.argv.includes('--store-api-key')) {
    try {
      await enrollApiKey(vault);
    } catch {
      process.stderr.write('Ключ не сохранён. Проверьте терминал и доступ к хранилищу ОС.\n');
      process.exitCode = 1;
    }
    app.quit();
    return;
  }
  const db = await openStorage(home, {
    migrationsFolder: join(__dirname, 'migrations'),
    nativeBinding: join(bindings, 'better_sqlite3.node'),
  });
  storage = db;
  logs.configure(db.getSettings('data'));
  logs.log('info', 'storage.ready', 'Базы данных готовы');
  if (app.isPackaged || process.env.FLOW_CODEX_MODE !== 'smoke') {
    gateway = await startMcp(home, logs, redactor, () => {
      try { agent?.gatewayLost(); } catch { logs.log('error', 'profile.failed', 'Не удалось отключить шлюз'); }
    });
  }
  agent = startAgent({ home, logs, publish, redactor, vault, config,
    readMemory: () => db.getSettings('memory'), endpoint: gateway?.endpoint });
  processes = await createProcesses(db, logs, publish, redactor, home, agent.workflow, agent.computerStatus, agent.openReplay);
  engine = startEngine({
    home, logs, vault, ...processes.engine,
    publish: status => publish('engine.changed', status),
  });
  const handlers = { ...createHandlers(db), ...agent.handlers, ...processes.handlers };
  dailyBackup = setInterval(() => {
    pendingBackup ??= db.backup()
      .catch(() => logs.log('error', 'backup.failed', 'Не удалось создать резервную копию настроек.'))
      .finally(() => { pendingBackup = undefined; });
  }, 24 * 60 * 60 * 1000);
  dailyBackup.unref();
  const renderer = session.defaultSession;
  renderer.protocol.handle('flow', serveUi);
  renderer.setPermissionCheckHandler(() => false);
  renderer.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  renderer.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !uiResource(url) }));

  for (const channel of requestChannels) {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      const reply = await dispatch(event, mainWindow?.webContents, handlers, channel, args);
      if (!reply.ok) {
        logs.log('warn', 'ipc.rejected', 'Запрос отклонён', { data: { channel, code: reply.error.code } });
      } else if (!channel.startsWith('logs.')) {
        logs.log('debug', 'ipc.completed', 'Запрос выполнен', { data: { channel } });
      }
      return reply;
    });
  }

  openWindow();
  app.on('activate', () => {
    if (!mainWindow) openWindow();
  });
}).catch(() => {
  logs.log('error', 'core.failed', 'Ошибка запуска приложения');
  dialog.showErrorBox('Поток', 'Не удалось подготовить приложение. Проверьте доступ к папке и версию базы данных.');
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.once('before-quit', (event) => {
  event.preventDefault();
  clearInterval(dailyBackup);
  void Promise.allSettled([config.close(), pendingBackup, processes?.close(), engine?.close(), agent?.close()]).then(async () => {
    await vault.drain();
    await gateway?.close();
    logs.log('info', 'core.stop', 'Сеанс завершён');
    await logs.close();
    storage?.close();
    app.quit();
  });
});
