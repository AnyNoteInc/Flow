import { visibleLog } from './log-access';
import { activityService } from './activity';
import { settingsTransfer } from './settings-transfer';
import { externalTools, type ExternalTools } from './tool-access';
import { callNews } from './stored-calls';
import { mcpServers, serverActive, type McpServers } from './mcp-servers';
import { projectWorkspaces, type ProjectWorkspaces } from './project-workspaces';
import { prepareWorkspace } from '@flow/engine';
import { authorizeLocalRestore, maintenance } from './maintenance';
import { roleBindings, type RoleBindings } from './role-bindings';
import { profileService, type ProfileService } from './profiles';
import { teamPackages, type TeamPackages } from './team-packages';
import { processMemories } from './process-memory';
import { codexMemoryFiles } from './codex-files';
import { localProject, toolRules } from './access';
import { preferences, systemPreferences } from './preferences';
import { menuBar } from './menu-bar';
import { loginItem } from './login-item';
import { defaultPolicy, toolAuthority } from '@flow/mcp';
import { lstat } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, Notification, protocol, safeStorage, session, shell, Tray, utilityProcess } from 'electron';
import { closedFolders, createConfigService, smokeHome, watchMemory } from '@flow/config';
import { supportArchive } from './support';
import { localNetwork } from '@flow/integrations';
import { createScreenLock } from '@flow/screen';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { authorizeReplayDelivery } from '@flow/integrations';
import { audiences, openStorage, type Storage } from '@flow/db';
import { events, ipcFailure, observabilityConnection, releaseName, type EventChannel, type FlowEvents } from '@flow/shared';
import { enrollApiKey } from './enroll';
import { createProcesses } from './processes';
import { companyFacts, processScope } from './repositories';
import { startEngine } from './engine';
import { startMcp } from './mcp';
import { startAgent } from './agent';
import { computerAccess, type ComputerAccess } from './computer-access';
import { ownBundleIds } from './own-bundle';
import { createSystemVault, memoryVault, type Vault } from './secrets';
import { testEncryption, testVault } from './test-vault';
import { localFolderHandlers } from './local-folders';
import { localBranchHandlers } from './local-branches';
import { localHistoryHandlers } from './local-history';
import { authorizedBrowserStep } from './agent-scope';
import { companyConnections } from './company-connections';
import { authorizeCompanyDelivery } from './company-delivery';
import { companyQueries, type CompanyQueries } from './company-queries';
import { companySources } from './company-sources';
import { channelProcess, exchangeSignIn, negotiateServers, telegramSecrets, ticketAllowlist } from './channel-process';
import { telegramSessions } from './telegram-sign-in';
import { requestChannels } from './channels';
import { dispatch, type Handlers } from './gateway';
import { rehearsalCodex } from './codex-binary';
import { consumeTestProfile } from './test-profile';
import { loginPath } from './tool-path';
import { updateNetwork, updateService, type UpdateService } from './updates';
import { isUiDocument, uiUrl } from './ui-protocol';
import { acquireProfile, finalize, protectQuit } from './lifecycle';
import { isolateSession, isolateWindow } from './renderer-security';
import { createBrowser } from './browser';
import { browserTools } from './browser-tools';
import { connectionChecks, extensionUsageOf, loadedSkillNames } from './extension-usage';

declare const APP_BUILD: string;
declare const QA_REPLAY: boolean;
declare const CODEX_VERSION: string;
declare const N8N_VERSION: string;
declare const N8N_NODE: string;

let mainWindow: BrowserWindow | undefined;
// Both test builds start only in a profile their launcher prepared: recordings, or the live wiring of a rehearsal (S6-17.7).
const testBuild = QA_REPLAY || !!rehearsalCodex;
const testHome = testBuild ? consumeTestProfile(process.env.FLOW_HOME, process.env.FLOW_TEST_RUN) : undefined;
if (testBuild && (!testHome || process.argv.includes('--store-api-key'))) process.exit(1);
delete process.env.FLOW_TEST_RUN;
const base = testHome ?? resolve(process.env.FLOW_HOME || join(homedir(), '.flow'));
const home = !app.isPackaged && process.env.FLOW_CODEX_MODE === 'smoke' ? smokeHome(base) : base;
const enrollment = process.argv.includes('--store-api-key');
app.enableSandbox();
// The built-in browser keeps cookies encrypted with a key from the system keychain. A test profile does not touch the keychain.
const training = testBuild || !app.isPackaged && process.env.FLOW_CODEX_MODE === 'replay';
if (training && process.platform === 'darwin') app.commandLine.appendSwitch('use-mock-keychain');
if (!acquireProfile(app, home, enrollment)) {
  app.exit(0);
} else {
  const redactor = createRedactor();
  const bindings = testBuild ? resolve(__dirname, '../../native') : app.isPackaged ? join(process.resourcesPath, 'native') : __dirname;
  const unavailable = async (): Promise<never> => { throw new Error('Хранилище недоступно в тестовой сборке.'); };
  const vault: Vault = testBuild ? { put: unavailable, resolve: unavailable, remove: unavailable, drain: async () => {} } :
    createSystemVault(home, safeStorage, redactor, join(bindings, 'keyring.node'));
  if (enrollment) startEnrollment(vault);
  else startDesktop(vault, redactor, bindings);
}

function reportShutdownFailure() {
  console.error('Не удалось завершить все операции перед выходом.');
}

function startEnrollment(vault: Vault) {
  const abort = new AbortController();
  let input: Promise<void> | undefined;
  const shutdown = protectQuit(async () => {
    abort.abort();
    await input?.catch(() => {});
    await vault.drain();
  }, () => app.quit(), reportShutdownFailure);
  app.on('before-quit', shutdown.beforeQuit);
  void app.whenReady().then(async () => {
    if (shutdown.exiting()) return;
    try {
      input = enrollApiKey(vault, abort.signal);
      await input;
    } catch {
      process.stderr.write('Ключ не сохранён. Проверьте терминал и доступ к хранилищу ОС.\n');
      process.exitCode = 1;
    }
    app.quit();
  });
}

function startDesktop(vault: Vault, redactor: ReturnType<typeof createRedactor>, bindings: string) {
  let storage: Storage | undefined;
  let servers: McpServers | undefined;
  let teams: TeamPackages | undefined;
  let profiles: ProfileService | undefined;
  let bindingsForRoles: RoleBindings | undefined;
  let external: ExternalTools | undefined;
  let browserAgent: ReturnType<typeof browserTools> | undefined;
  let projects: ProjectWorkspaces | undefined;
  let processes: Awaited<ReturnType<typeof createProcesses>> | undefined;
  let engine: ReturnType<typeof startEngine> | undefined;
  let agent: ReturnType<typeof startAgent> | undefined;
  let programs: ComputerAccess | undefined;
  let gateway: Awaited<ReturnType<typeof startMcp>> | undefined;
  let dailyBackup: NodeJS.Timeout | undefined;
  let upkeep: ReturnType<typeof maintenance> | undefined;
  let activity: ReturnType<typeof activityService> | undefined;
  let pendingBackup: Promise<void> | undefined;
  let company: ReturnType<typeof companySources> | undefined;
  let queries: CompanyQueries | undefined;
  let updates: UpdateService | undefined;

  const replay = QA_REPLAY || (!app.isPackaged && process.env.FLOW_CODEX_MODE === 'replay');
  // Nothing of a test profile leaves this computer, whichever Codex answers in it.
  const isolated = replay || testBuild;
  // S6-04: the menu bar icon and the login item. The icon is real in the test profile too; the
  // login item changes the system only in a packaged build outside it.
  const bar = menuBar({
    createTray: () => {
      const tray = new Tray(nativeImage.createFromPath(join(__dirname, 'tray', 'flowTemplate.png')));
      logs.log('info', 'tray.shown', 'Значок «Потока» в строке меню включён');
      return tray;
    },
    buildMenu: items => Menu.buildFromTemplate(items),
    dock: process.platform === 'darwin' ? app.dock : undefined,
    windowOpen: () => mainWindow !== undefined,
    open: showWindow,
    quit: () => app.quit(),
    status: () => {
      try {
        const update = updates?.available();
        return { running: storage?.runs.overview().totals.running ?? 0, pending: (storage?.inbox.list({ status: 'pending' }, { owner: agent?.owner() }).length ?? 0) + (programs?.waiting() ?? 0) + (browserAgent?.waiting() ?? 0), ...(update && { update }) };
      } catch { return { running: 0, pending: 0 }; }
    },
  });
  function showWindow(address?: string) {
    if (!mainWindow) { openWindow(address); return; }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    if (address) void mainWindow.loadURL(uiUrl + address).catch(() => {});
  }
  // S8-08: the agent waits, and the person may be in another program. The words never name what is on the card.
  const shownNotices = new Set<Notification>();
  function attention(text: string, address: string) {
    if (!system.notify('inbox') || isolated || mainWindow?.isFocused() || !Notification.isSupported()) return;
    const notice = new Notification({ title: 'Поток', body: text });
    shownNotices.add(notice);
    const forget = () => shownNotices.delete(notice);
    notice.on('click', () => { forget(); showWindow(address); }).on('close', forget).on('failed', forget);
    if (shownNotices.size > 20) shownNotices.delete(shownNotices.values().next().value!);
    notice.show();
  }
  let barRefresh: NodeJS.Timeout | undefined;
  const refreshBar = () => {
    barRefresh ??= setTimeout(() => { barRefresh = undefined; bar.refresh(); }, 300);
    barRefresh.unref();
  };
  const system = systemPreferences(replay, kind => publish('settings.notice', kind), {
    tray: on => bar.configure(on),
    login: loginItem({ platform: process.platform, real: app.isPackaged && !isolated,
      set: settings => app.setLoginItemSettings(settings), get: options => app.getLoginItemSettings(options) }),
  });
  const browserLogs = {
    blocked: 'Браузер не открыл адрес вне разрешённых',
    external: 'Браузер не открыл ссылку на другую программу',
    download: 'Браузер не сохранил файл',
    crashed: 'Страница встроенного браузера перестала отвечать',
  };
  const browser = createBrowser({
    home, isolated, window: () => mainWindow, publish: state => publish('browser.changed', state),
    log: (event, data) => logs.log('warn', 'browser.' + event, browserLogs[event], data && { data }),
  });
  function publish<E extends EventChannel>(channel: E, payload: FlowEvents[E]) {
    if (['runs.changed', 'inbox.changed', 'inbox.new', 'inbox.publication', 'inbox.command', 'updates.changed', 'computer.reviews', 'browser.reviews'].includes(channel)) refreshBar();
    if (channel === 'settings.accessChanged') agent?.accessChanged();
    if (channel === 'agent.screen') activity?.screen(payload as FlowEvents['agent.screen']);
    if (['runs.changed', 'run.step', 'runs.capacity', 'settings.changed', 'settings.accessChanged', 'schedules.changed',
      'comms.changed','agent.screen', 'inbox.changed', 'inbox.publication', 'inbox.command', 'watches.changed', 'chat.changed'].includes(channel)) activity?.schedule();
    const contents = mainWindow?.webContents;
    if (!contents || contents.isDestroyed() || !isUiDocument(contents.getURL())) return;
    const update = events[channel].safeParse(payload);
    if (!update.success) return;
    try {
      contents.send(channel, update.data);
      if ((channel === 'inbox.new' || channel === 'inbox.command' || channel === 'inbox.publication') &&
          update.data && typeof update.data === 'object' && 'status' in update.data && update.data.status === 'pending')
        system.notify('inbox');
      if (channel === 'watch.hit' && storage?.getSettings('watches').watchLimits?.location === 'both') system.notify('watch');
    }
    catch { /* The window can close during dispatch. State is refreshed on mount. */ }
  }

  function configReport() {
    const report = config.report();
    const owner = agent?.owner();
    if (!owner || !servers) return report;
    const confirmed = new Set(servers.scan(owner).items.filter(serverActive).map(item => item.path));
    for (const team of teams?.collect(owner).teams ?? [])
      if (!team.damaged && team.state === 'approved') confirmed.add('packages/' + team.name);
    if (profiles) {
      const { entries, errors } = profiles.catalog(owner);
      for (const { row } of entries) {
        if (row.origin.kind === 'built-in') continue;
        const path = row.kind === 'skill' ? row.path + '/SKILL.md' : row.path;
        if (row.status === 'plain' || row.status === 'approved') confirmed.add(path);
        else {
          report.loaded = report.loaded.filter(item => item !== path);
          if (!report.pending.includes(path)) report.pending.push(path);
        }
      }
      for (const { path, line, message } of errors) if (!report.errors.some(item => item.path === path))
        report.errors.push({ path, line, message });
    }
    report.pending = report.pending.filter(path => !confirmed.has(path));
    report.loaded.push(...[...confirmed].filter(path => !report.loaded.includes(path)));
    report.loaded.sort();
    return report;
  }
  let notes: ReturnType<typeof watchMemory> | undefined;
  const config = createConfigService(home, onlyProcesses => {
    let report;
    try { report = configReport(); } catch {
      report = config.report();
      report.errors.push({ path: '.', message: 'Не удалось повторно проверить источники.' });
    }
    // The profile of Codex and the servers are made of the other files (S8-11).
    if (!onlyProcesses) {
      try { agent?.rebuild(); } catch {
        logs.log('error', 'profile.failed', 'Не удалось обновить профиль Codex');
        report.errors.push({ path: 'state/codex', message: 'Не удалось обновить профиль Codex.' });
      }
      try { servers?.refresh(); } catch { logs.log('warn', 'mcp.refresh.failed', 'Не удалось обновить список серверов'); }
    }
    processes?.configChanged();
    publish('config.changed', report);
    if (!onlyProcesses || report.errors.length) logs.log(report.errors.length ? 'warn' : 'info', 'config.changed', 'Файлы настроек изменились', {
      data: { loaded: report.loaded.length, pending: report.pending.length, errors: report.errors.length },
    });
  }, redactor.containsSecret);
  const grants=()=>processes?.runAccess()??[];
  const canShow=(line:FlowEvents['log.append'])=>visibleLog(storage,grants,line);
  const logs = createSessionLogger(home, {
    redactor,
    deferRetention: true,
    onLine: line => {
      if (line.event === 'activity.record') activity?.written(line);
      if (line.source === 'mcp-gateway') activity?.schedule();
      if (!canShow(line)) return;
      publish('log.append', line);
      if (line.run) publish('run.log', { ...line, run: line.run });
    },
    onError: () => console.error('Не удалось записать или обработать журнал.'),
  });
  if (isolated) localNetwork(() => logs.log('warn', 'network.blocked', 'Заблокировано внешнее подключение'));
  logs.log('info', 'core.start', 'Ядро «Потока» запущено');

  app.setAppLogsPath(join(home, 'logs', 'processes'));
  protocol.registerSchemesAsPrivileged([
    { scheme: 'flow', privileges: { standard: true, secure: true } },
  ]);

  let starting: Promise<void> | undefined;
  const shutdown = protectQuit(async () => {
    await starting?.catch(() => {});
    clearInterval(dailyBackup);
    clearTimeout(barRefresh);
    bar.close();
    external?.reset();
    servers?.cancel();
    await updates?.close();
    await upkeep?.drain();
    await finalize([
      [() => config.close(), () => notes?.close(), () => processes?.browserSteps?.close(), () => browserAgent?.close(), () => browser.close(), () => pendingBackup, () => company?.close(), () => queries?.close(), () => processes?.close(), () => engine?.close(), () => agent?.close()],
      [() => projects?.close(), () => vault.drain(), () => gateway?.close()],
      [() => activity?.close()],
      [() => logs.log('info', 'core.stop', 'Сеанс завершён')],
      [() => logs.close()],
      [() => storage?.close()],
    ]);
    upkeep?.finish();
  }, () => app.quit(), reportShutdownFailure);
  app.on('before-quit', shutdown.beforeQuit);
  // macOS keeps the app after its window closes, as every Mac app does; elsewhere only the menu bar icon does.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !bar.keepsRunning()) app.quit();
  });

  function createHandlers(db: Storage, revokeTools: () => void): Handlers {
    return {
      ...preferences(home, db, system, { codex: CODEX_VERSION, n8n: N8N_VERSION, node: N8N_NODE }, redactor, path => shell.openPath(path)),
      ...updates!.handlers,
      'engine.status': () => engine!.status(),
      'logs.list': async filter => {
        const rows=await logs.list(filter);
        if (filter?.kind!=='run') return rows;
        const access=grants();
        return rows.filter(row=>db.runs.visible(row.id,access));
      },
      'logs.query': async filter => (await logs.query(filter,canShow)).filter(canShow),
      'logs.exportForSupport': session => supportArchive(home, logs, session,db),
      'settings.get': group => db.getSettings(group),
      'settings.set': async (...args) => {
        // Copies of repositories are bound to their folder, so only the training profile moves them.
        if (!replay && args[0] === 'data' && args[1].workspace) throw new Error('Test profile required');
        if (args[0] === 'data' && args[1].workspace) await prepareWorkspace(home, args[1].workspace);
        if (args[0] === 'memory' && agent) await agent.saveMemory(args[1], () => db.setSettings(...args));
        else if (args[0] === 'codex' && args[1].slots !== undefined && engine && processes) {
          const target = engine;
          const next = args[1].slots;
          await processes.resize(next, () => target.resize(next, () => db.setSettings(...args)));
          projects?.resize();
        } else db.setSettings(...args);
        if (args[0] === 'watches') processes?.configureSources();
        if (args[0] === 'updates') void updates?.configured(args[1]);
        if (args[0] === 'codex' && args[1].presets) processes?.profilesChanged();
        if (args[0] === 'data') {
          logs.configure(args[1]);
          // The history cannot be brought back: a real one is cleaned at the next start or day, not by a slip in a list.
          if (replay && args[1].runRetentionDays) upkeep?.collect();
        }
        if (args[0] === 'general') system.apply(db.getSettings('general'));
        logs.log('info', 'settings.changed', 'Настройки сохранены', {
          data: { group: args[0], fields: Object.keys(args[1]) },
        });
        if (args[0] === 'data' && args[1].workspace) { revokeTools(); publish('settings.accessChanged', null); publish('memory.changed', null); }
        publish('settings.changed', { group: args[0], patch: args[1] });
        return null;
      },
      'config.report': configReport,
      'config.openFolder': async () => {
        if (!(await lstat(home)).isDirectory()) throw new Error('Недоступная папка «Потока».');
        const failure = await shell.openPath(home);
        if (failure) throw new Error('Не удалось открыть папку «Потока».');
        return null;
      },
    };
  }

  function openWindow(address = '') {
    if (shutdown.exiting() || mainWindow) return;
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
        devTools: !app.isPackaged && !testBuild,
      },
    });
    mainWindow = window;
    isolateWindow(window.webContents);
    // A reload or a crash of the interface leaves no panel to show a page in.
    window.webContents.on('render-process-gone', () => browser.detach(window));
    // Only a committed load counts: a navigation the window refuses would otherwise hide the page for good.
    window.webContents.on('did-navigate', () => browser.detach(window));
    window.once('closed', () => {
      browser.detach();
      mainWindow = undefined;
      processes?.screenClosed();
      bar.windowChanged();
    });
    bar.windowChanged();
    window.once('ready-to-show', () => {
      if (shutdown.exiting()) return;
      window.show();
      logs.log('info', 'window.ready', 'Главное окно открыто');
    });
    void window.loadURL(uiUrl + address).catch(() => {
      // Closing the window while it loads fails the load too (ERR_FAILED), a moment before the
      // window is gone. Only a window that is still there means the interface itself is broken.
      setTimeout(() => {
        if (window.isDestroyed() || shutdown.exiting()) return;
        console.error('Не удалось открыть интерфейс «Потока». Проверьте сборку.');
        app.quit();
      }, 1000);
    });
  }

  async function initialize() {
    // Opened from Finder or at login, the application does not see the folders of the person's build tools.
    const toolPath = app.isPackaged && !isolated && process.platform !== 'win32' ? loginPath().catch(() => undefined) : undefined;
    isolateSession(session.defaultSession, isolated ? () => {
      logs.log('warn', 'network.blocked', 'Заблокировано сетевое обращение из окна');
    } : undefined);
    const db = await openStorage(home, {
      mode: replay ? 'replay' : 'live',
      authorizeDelivery: replay ? authorizeReplayDelivery : authorizeCompanyDelivery,
      authorizeRestore: authorizeLocalRestore,
      migrationsFolder: join(__dirname, 'migrations'),
      nativeBinding: join(bindings, 'better_sqlite3.node'),
    });
    storage = db;
    if (shutdown.exiting()) return;
    if (replay) {
      await prepareWorkspace(home, db.getSettings('data').workspace ?? 'workspace');
      projects = projectWorkspaces(home, db);
      projects.recover();
    }
    upkeep = maintenance(home, db, async () => {
      if (shutdown.exiting() || !mainWindow) return false;
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: 'Сбросить состояние «Потока»?',
        detail: 'Остановим прогоны и закроем приложение. Навсегда удалятся чаты, прогоны со снимками, карточки «Входящих», журнал решений, статистика и память Codex. Опубликованные процессы остановятся, их нужно будет опубликовать заново. ' +
          'Настройки, заметки в memory/, процессы, серверы MCP, ветки репозиториев, журналы и резервные копии останутся.',
        buttons: ['Отмена', 'Сбросить и закрыть'], defaultId: 0, cancelId: 0,
      });
      return response === 1 && !shutdown.exiting();
    }, () => {
      logs.log('info', 'storage.shutdown', 'Подтверждено обслуживание при закрытии');
      setTimeout(() => app.quit(), 250);
    }, () => logs.log('warn', 'storage.retention.failed', 'Не удалось очистить устаревшие снимки'), {
      owner: generation => agent?.owner(generation),
      session: () => shutdown.exiting() ? undefined : agent?.sessionId(),
      async confirm(copy) {
        if (!mainWindow || shutdown.exiting()) return false;
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning', message: 'Восстановить настройки и закрыть «Поток»?',
          detail: 'Копия от ' + new Date(copy.createdAt).toLocaleString('ru-RU') + ' · ' + copy.path +
            '. Остановим прогоны и сохраним текущую базу. Права, подключения, настройки памяти, доверие, наблюдения, правила и расписания останутся текущими. Тексты Markdown останутся без изменений.',
          buttons: ['Отмена', 'Восстановить и закрыть'], defaultId: 0, cancelId: 0,
        });
        return response === 1 && !shutdown.exiting();
      },
    });
    logs.configure(db.getSettings('data'));
    logs.attachIndex(db.logs);
    logs.log('info', 'storage.ready', 'Базы данных готовы');
    activity = activityService(db, logs, () => publish('activity.changed', null),
      ()=>audiences(db.runs.mode,grants()));
    await activity.start();
    const tools = toolAuthority({
      // A live Codex works longer than a recorded one (S6-17.3e4).
      ...(!replay && { lifetime: 310_000 }),
      policy: (role, name) => db.permissions.policy(role, name) ?? defaultPolicy(name),
      sensitive: value => redactor.containsSecret(value),
      current(subject) {
        if (shutdown.exiting() || !agent?.activeSubject(subject) || (subject.profileSlot && !bindingsForRoles?.live(subject))) return false;
        // S7-09: n8n waits while the core runs a browser step, so its run is waiting, not running.
        // S7-13: the run of an interface check waits on its verify step and runs, with a tab of its own.
        if (subject.area === 'browser' && subject.runId) return !!authorizedBrowserStep(db, subject) || !!processes?.checkSubject(subject);
        if (subject.runId) {
          const run = db.runs.get(subject.runId);
          // S8-06: an agent whose call waited for the person finishes its step while n8n holds the execution.
          return !!run.version && run.workflowId === subject.workflowId &&
            (run.status === 'running' || run.status === 'waiting' && db.runs.activeStep(run.id)?.kind === 'agent');
        }
        return true;
      },
      operations: () => ({ ...processes?.tools, ...browserAgent?.tools, ...programs?.tools }),
      isolated: () => !!gateway?.available() && !shutdown.exiting(),
      external: subject => external?.operations(subject) ?? [],
      audit(entry) {
        db.permissions.audit(entry);
        const { status, name, subject } = entry;
        logs.log(status === 'denied' || status === 'failed' ? 'warn' : 'info', 'mcp.' + status, {
          allowed: 'Вызов инструмента разрешён', asked: 'Запрошено решение человека', completed: 'Инструмент завершил работу',
          cancelled: 'Вызов отменён', denied: 'Отказ в доступе к инструменту', failed: 'Вызов инструмента завершился ошибкой',
        }[status], { source: 'mcp-gateway', thread: subject?.threadId, run: subject?.runId,
          data: { tool: name ?? 'gateway', role: subject?.role ?? null, workflowId: subject?.workflowId ?? null } });
      },
    });
    if (app.isPackaged || process.env.FLOW_CODEX_MODE !== 'smoke') {
      const linked = (change: () => void) => {
        try { change(); } catch { logs.log('error', 'profile.failed', 'Не удалось переключить шлюз'); }
        servers?.linked();
      };
      gateway = await startMcp({
        fork: () => utilityProcess.fork(join(__dirname, 'mcp-gateway.cjs'), [], {
          serviceName: 'Flow MCP', cwd: home, stdio: 'ignore',
          // S8-06: the gateway holds the connections to the person's MCP servers; a test build reaches this computer only.
          env: { ...(isolated && { FLOW_MCP_LOOPBACK: '1' }), HOME: home, USERPROFILE: home, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        }),
        logs, redactor, tools,
        lost: () => { linked(() => agent?.gatewayLost()); }, back: endpoint => { linked(() => agent?.gatewayBack(endpoint)); },
        session: (connection, session) => { servers?.renewed(connection, session); },
        changed: connection => { void servers?.listed(connection).catch(() => logs.log('warn', 'mcp.refresh.failed', 'Не удалось обновить список инструментов')); } });
    }
    if (shutdown.exiting()) return;
    const found = await toolPath;
    if (found) process.env.PATH = found;
    if (shutdown.exiting()) return;
    // S7-10: the person's folders of repositories; only shown, nothing of them goes to Codex.
    const folders = localFolderHandlers({ db, home, owner: generation => agent?.owner(generation), window: () => mainWindow, dialog: () => dialog });
    // S7-11: Flow's branches of those repositories, in its own clone; a push waits in «Входящие».
    db.branches.recover();
    const branches = localBranchHandlers({ db, home, folders, owner: generation => agent?.owner(generation), local: replay,
      changed: () => publish('inbox.pushes', null), leaving: async branch => { await agent?.leaveBranch(branch); }, sensitive: text => redactor.containsSecret(text),
      // The code of the repository no longer goes to Codex: a turn of a session in one of its branches stops now.
      sealed: repository => void Promise.resolve().then(async () => {
        const state = await agent?.handlers['chat.state']!('main');
        const route = state?.route;
        if (state?.busy && route?.kind === 'branch' && db.branches.branch(route.branch)?.repository === repository) await agent?.handlers['chat.cancel']!('main');
      }).catch(() => logs.log('warn', 'repos.perimeter', 'Не удалось остановить ход сессии в ветке')) });
    const withScreen = createScreenLock();
    programs = computerAccess({ store: db.computer, owner: generation => agent?.owner(generation), own: ownBundleIds(), enabled: db.access.application,
      redact: redactor.text, withScreen, changed: () => publish('computer.reviews', null),
      decided: (...decision) => agent?.decided(...decision) ?? false,
      log: (event, data) => {
        if (event === 'review') attention('Агент в чате ждёт вашего решения.', '#/overview');
        logs.log('info', 'computer.' + event, {
        review: 'Агент ждёт решения о программе', approve: 'Человек разрешил работу в программе', look: 'Человек разрешил только смотреть', reject: 'Человек отказал',
        expire: 'Карточка истекла', refused: 'Агента не пустили в программу', acts: 'Агент работает в программе', looks: 'Агент смотрит программу',
        }[event], { source: 'codex-host', data });
      } });
    agent = startAgent({ home, logs, publish, redactor, vault, config,
      watchSession: () => { servers?.cancel(); external?.reset(); processes?.watchSession(); }, noteMessage: activity?.message,
      conversations: { history: db.chats, projects, repo: () => replay && db.access.repo(localProject.id), targets: () => processes?.targets() ?? [],
        ...(!replay && { kinds: ['personal', 'process', 'branch'] as const, facts: () => companyFacts(db) }),
        disconnect: () => processes?.closeSessionRuns(),
        workspace: () => db.getSettings('data').workspace ?? 'workspace',
        runTitle: id => { try { return db.runs.get(id).event.title; } catch { return undefined; } },
        branchRoute: id => {
          const found = db.branches.branch(id);
          const row = found && db.branches.get(found.repository);
          const folder = row && db.folders.get(row.folder);
          return folder && { name: found!.name, repository: basename(row.place || folder.path), perimeter: row.perimeter };
        },
        branch: id => branches.chat(id),
        dispatch: (route, id, valid) => processes?.dispatchMessage(route, id, valid) },
      branchPlace: branches.place,
      readMemory: () => db.getSettings('memory'), tools, endpoint: gateway?.endpoint(), programs, application: db.access.application,
      removed: conversation => { browserAgent?.forget(conversation); external?.forget(conversation); },
      audit: action => db.trackProcessMemory(action, 'codex-runs') });
    if (replay) teams = teamPackages(home, db, agent.owner, redactor, () => {
      servers?.refresh();
      processes?.profilesChanged();
      publish('config.changed', configReport());
    }, graph => {
      if (!processes) throw new Error('Workflows not ready');
      return processes.stageWorkflow(graph);
    });
    // S8-06: one registry of MCP servers for every build. A test profile keeps their keys in memory and gives programs its own folder.
    servers = mcpServers({
      home, db, redactor, teams, owner: agent.owner, upstream: gateway?.upstream,
      vault: isolated ? memoryVault(name => name.startsWith('live-mcp.'), redactor) : vault,
      person: { home: isolated ? home : homedir(), env: process.env },
      online: () => !shutdown.exiting() && !!gateway?.available(),
      open: url => shell.openExternal(url),
      async confirm({ message, detail, button }) {
        if (!mainWindow || shutdown.exiting()) return false;
        const { response } = await dialog.showMessageBox(mainWindow, { type: 'question', message, detail, buttons: ['Отмена', button], defaultId: 0, cancelId: 0 });
        return response === 1 && !shutdown.exiting();
      },
      changed() {
        tools?.refresh();
        external?.refresh();
        publish('mcp.changed', null);
        publish('config.changed', configReport());
      },
    });
    if (teams) profiles = profileService(home, db, agent.owner, teams, redactor, () => {
      processes?.profilesChanged();
      tools?.refresh();
      publish('config.changed', configReport());
    });
    if (profiles) bindingsForRoles = roleBindings(home, db, profiles, servers, redactor);
    external = externalTools({
      permits: bindingsForRoles?.permits,
      home, db, servers, owner: agent.owner, redactor,
      current: subject => !!agent?.activeSubject(subject) && !!gateway?.available() && !shutdown.exiting(),
      ready: () => !!gateway?.available() && !shutdown.exiting(),
      reviewed(status, { id, threadId, runId, role, reason }) {
        if (status === 'pending') attention('Агент ждёт решения о вызове на сервере.', '#/inbox');
        logs.log(status === 'failed' || status === 'unknown' ? 'warn' : 'info', 'mcp.review.' + status, {
          pending: 'Вызов ждёт решения человека', approved: 'Разрешён один вызов', rejected: 'Вызов отклонён', expired: 'Карточка вызова больше не действует',
          done: 'Разрешённый вызов выполнен', failed: 'Разрешённый вызов не удался', unknown: 'Неизвестно, выполнен ли разрешённый вызов',
        }[status], { source: 'mcp-gateway', thread: threadId, run: runId, data: { id, role, ...(reason && { reason }) } });
      },
      // S8-06: an approved call has been made, or will never be. The chat or the run that asked for it goes on with the result.
      decided(result) {
        if (result.subject.conversation) agent?.decided(result.subject.conversation, callNews(result));
        else processes?.callDecided?.(result);
      },
      changed: () => publish('tools.changed', null),
      permissionsChanged: () => { tools?.refresh(); publish('mcp.changed', null); publish('settings.accessChanged', null); },
    });
    const memories = processMemories(home, db, agent, redactor, logs, () => publish('memory.changed', null),()=>processes?.runAccess()??[],
      () => processes?.workflowNames() ?? []);
    notes = watchMemory(home, () => publish('memory.changed', null));
    const codexFiles = codexMemoryFiles({ home, replay, redactor, owner: agent.owner, open: path => shell.openPath(path),
      processes: async () => (await agent!.handlers['memory.processes.status']!()).account });
    // S6-17.1: the test build keeps company secrets in memory only, like the team device token.
    // S7-08: the agent's tools of the built-in browser. S7-09: the test build keeps service-account passwords, the seal
    // of browser steps and the n8n credentials as safeStorage ciphers in a file of its FLOW_HOME, so that a run goes on
    // after a restart; the OS keychain is not touched.
    const stepVault = training ? testVault(home, testEncryption(home, safeStorage), name => name.startsWith('browser.') || name.startsWith('n8n.'), redactor) : vault;
    browserAgent = browserTools({
      home, browser: browser.agent, store: db.browser, owner: generation => agent?.owner(generation),
      vault: stepVault,
      runStep: subject => authorizedBrowserStep(db, subject),
      runCheck: subject => processes?.checkSubject(subject),
      runSending: (run, card) => !!processes?.browserSteps?.sending(run, card),
      runCard: (run, card, kind, outcome) => processes?.browserSteps?.decided(run, card, kind, outcome),
      decided: (conversation, text, go) => { agent?.decided(conversation, { text, go }); },
      sensitive: text => redactor.containsSecret(text), changed: () => publish('browser.reviews', null),
      log: (event, data) => {
        if (event === 'review' || event === 'signin') attention('Агент ждёт вашего решения.', '#/inbox');
        logs.log('info', 'browser.agent.' + event, {
        review: 'Агент ждёт решения во «Входящих»', signin: 'Агент ждёт входа человека', login: 'Вход служебной учётной записью',
        stale: 'Страница изменилась: форма не отправлена', submitted: 'Форма отправлена после одобрения', failed: 'Форму не удалось отправить',
        }[event] ?? 'Браузер агента', { source: 'mcp-gateway', ...(data && { data }) });
      },
    });
    const companyVault = testBuild ? memoryVault(name => name.startsWith('company.') || name.startsWith('telegram-db.'), redactor) : vault;
    // S6-17.2: the connectors process of the company systems. The test profile reaches loopback only.
    const connectors = (serviceName: string, mode: 'company' | 'queries') => () => utilityProcess.fork(join(__dirname, 'company-connectors.cjs'), [], {
        serviceName, cwd: home, stdio: 'ignore',
        env: { HOME: home, USERPROFILE: home, FLOW_CONNECTOR_MODE: mode, ...(isolated && { FLOW_CONNECTOR_LOOPBACK: '1' }),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      });
    const polled = companySources({ db, vault: companyVault, logs, fork: connectors('Flow Company Connectors', 'company'),
      status: (id, online) => publish('connector.status', { id, status: online ? 'online' : 'offline' }) });
    company = polled;
    // S6-17.6: Grafana, Elasticsearch and Jaeger for agents, in a process of its own.
    queries = companyQueries({ db, vault: companyVault, logs, fork: connectors('Flow Company Queries', 'queries') });
    const observed = queries;
    // S6-17.5: mail and messengers run in a process of their own, outside the test profile. In it the
    // process serves «Проверить подключение» only, and reaches loopback only.
    const channel = (serviceName: string, mail: boolean, env: Record<string, string> = {}) => () =>
      utilityProcess.fork(join(__dirname, 'company-channel.cjs'), [], {
        serviceName, cwd: home, stdio: 'ignore', respondToAuthRequestsFromMainProcess: mail,
        env: { HOME: home, USERPROFILE: home, FLOW_CONNECTOR_MODE: 'channel', ...(isolated && { FLOW_CONNECTOR_LOOPBACK: '1' }), ...env,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      });
    const channels = {
      exchange: channelProcess({ fork: channel('Flow Company Mail', true) }),
      // TDLib is native code from this application's own bundle (S6-17.5b), never from FLOW_HOME.
      telegram: channelProcess({ fork: channel('Flow Telegram', false, { FLOW_CONNECTOR_HOME: home, FLOW_TDLIB: bindings }),
        secrets: telegramSecrets(companyVault) }),
    };
    const telegram = telegramSessions({ home, channel: channels.telegram, vault: companyVault,
      connection: name => db.companyConnections.get(name)?.connection,
      changed: (connection, state) => processes?.sessionChanged(connection, state) });
    await telegram.sweep(db.companyConnections.list().flatMap(({ connection }) => connection.kind === 'telegram' ? [connection.name] : []))
      .catch(() => logs.log('warn', 'telegram.sweep.failed', 'Не удалось удалить сессию Telegram без подключения', { source: 'connectors' }));
    const signIn = exchangeSignIn({ channel: channels.exchange, vault: companyVault });
    app.on('login', (event, contents, details, info, callback) => {
      event.preventDefault();
      void signIn(contents, details, info).then(answer => answer ? callback(answer.user, answer.password) : callback(), () => callback());
    });
    // The ticket allowlist is the network service's, not one session's: the built-in browser would send the ticket too,
    // so it guards these hosts from other sites.
    const ticketServers = () => {
      const servers = negotiateServers(db.companyConnections.list().map(view => view.connection));
      session.defaultSession.allowNTLMCredentialsForDomains(ticketAllowlist(servers));
      browser.setTickets(servers ? servers.split(',') : []);
    };
    ticketServers();
    powerMonitor.on('suspend', polled.suspend);
    powerMonitor.on('suspend', observed.stop);
    powerMonitor.on('resume', polled.resume);
    processes = await createProcesses(db, logs, publish, redactor, home,
      (task, signal) => {
        // S6-17.3d2: outside the test profile the core already scoped the task to the company repository.
        if (!replay) return memories.execute(task.runId, task.role, context =>
          agent!.workflow({ ...task, context, closed: closedFolders(db.folders.list().map(folder => folder.path)) }, signal));
        if (!bindingsForRoles) throw new Error('Local roles unavailable');
        return bindingsForRoles.withRole(task.role, localProject.id, task.threadId, '', { workflow: 'sentry-fix', run: task.runId },
          binding => memories.execute(task.runId, task.role, context => agent!.workflow({ ...task, binding, context }, signal)));
      },
      agent.computerStatus, agent.openReplay,
      (task, signal, job) => job ? memories.execute(job.runId, task.role, context =>
        agent!.graphAgent({ ...task, context,
          ...(!replay && { scope: processScope(db, job.workflowId), ...(job.memory && { memory: true as const }) }) }, signal, job)) :
        agent!.graphAgent(task, signal),
      () => engine?.testRuntime(), () => engine?.restartTestEngine(), agent.assist, agent.acceptedDraft, { ...agent, withScreen }, () => tools?.clear(), memories, bindingsForRoles,
      { vault: training ? memoryVault(['team-device'], redactor) : vault, version: app.getVersion(),
        deviceName: hostname().replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 64) || 'Поток' }, polled, channels, observed, { ...browserAgent.tools, ...programs.tools },
      // S7-09: the browser step's agent works without memory, with the browser tools of its run only, and outside every
      // repository: it reads untrusted pages, so nothing of the code is in its folder or input.
      { tools: browserAgent, vault: stepVault,
        agent: (task, signal, job) => agent!.graphAgent({ ...task, ...(!replay && { scope: { code: false as const, reason: 'none' as const } }) }, signal, job),
        restoreTokens: tokens => engine ? engine.restoreTokens(tokens) : Promise.reject(new Error('No engine')),
        log: (level, event, message, run) => logs.log(level, event, message, { source: 'engine', run }) },
      { waiting: external.waiting, drop: external.endRun });
    const steps = browserAgent;
    browser.agent.onResume((tab, run) => steps.resumed(tab, run));
    if (shutdown.exiting()) return;
    upkeep.collect();
    engine = startEngine({
      home, logs, vault, ...processes.engine, ...(testBuild && { testVault: stepVault }),
      publish: status => publish('engine.changed', status),
    });
    const manager = processes;
    const localAgent = agent;
    const localEngine = engine;
    const transfer = settingsTransfer({ db, home, account: agent, redactor, external, runtime: {
      active: () => !shutdown.exiting() && !!mainWindow && !upkeep?.resetting(),
      environment: owner => ({
        declarations: external?.declarations(owner) ?? [],
        toolChoices: (role, name) => toolRules(db, manager.tools, role, name).choices,
        workflow: manager.activeWorkflow,
      }),
      exclusive: upkeep.exclusive,
      async confirm(preview) {
        if (!mainWindow || shutdown.exiting()) return false;
        const access = preview.changes.filter(row => row.attention !== 'normal').sort((a, b) =>
          Number(b.attention === 'perimeter') - Number(a.attention === 'perimeter') ||
          Number(['Да', 'Разрешить'].includes(b.after)) - Number(['Да', 'Разрешить'].includes(a.after)));
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning', message: 'Применить изменения из flow.export.toml?',
          detail: 'Снимок ' + preview.digest.slice(0, 12) + ' · изменений ' + preview.changes.length +
            ' · прав и периметра ' + access.length + '. Перед применением будет проверена резервная копия flow.db.' +
            (access.length ? '\n\n' + access.slice(0, 8).map(row => row.label + ' · ' + row.before + ' → ' + row.after).join('\n') : '') +
            (access.length > 8 ? '\nЕщё изменений доступа в сравнении · ' + (access.length - 8) : ''),
          buttons: ['Отмена', 'Применить настройки'], defaultId: 0, cancelId: 0,
        });
        return response === 1 && !shutdown.exiting();
      },
      async prepare(value, groups, commit) {
        function applyChanges() {
          commit();
          // Withdraw permissions from existing thread catalogs at commit time.
          // A later grant may only reach a new thread, even without a turn in between.
          if (groups.includes('permissions')) tools?.refresh();
        }
        const apply = async () => {
          const limit = value.codex.slots;
          if (groups.includes('codex') && db.getSettings('codex').slots !== limit)
            await manager.resize(limit, () => localEngine.resize(limit, applyChanges));
          else applyChanges();
        };
        if (groups.includes('memory')) await localAgent.saveMemory(value.memory, apply);
        else await apply();
      },
      notify(groups, ruleIds) {
        manager.imported(groups, ruleIds);
        if (groups.includes('permissions')) { external?.refresh(); publish('mcp.changed', null); }
        if (groups.includes('codex')) projects?.resize();
        if (groups.includes('general')) system.apply(db.getSettings('general'));
        if (groups.includes('data')) logs.configure(db.getSettings('data'));
        if (groups.includes('updates')) void updates?.configured(db.getSettings('updates'));
        for (const group of groups) if (group !== 'processes' && group !== 'connections' && group !== 'schedules' && group !== 'rules')
          publish('settings.changed', { group, patch: db.getSettings(group) });
      },
    } });
    // S7-12: the last check of each connection, in memory only.
    const checks = connectionChecks(name => db.companyConnections.get(name)?.revision);
    const connections = companyConnections({ store: db.companyConnections, vault: companyVault,
      changed: (before, after) => {
        checks.forget(before?.name, after?.name);
        polled.changed(before, after); observed.changed(before, after); processes?.configureSources();
        ticketServers(); processes?.connectionChanged(before, after);
      },
      leave: connection => connection.kind === 'telegram' ? telegram.leave(connection) : Promise.resolve({ remote: true }) });
    // S8-01: only an installed build looks for a new version, in a network session of its own.
    updates = updateService({
      version: app.getVersion(), build: APP_BUILD, folder: join(home, 'state/updates'),
      network: app.isPackaged && !isolated ? updateNetwork(session.fromPartition('flow-updates', { cache: false })) : undefined,
      settings() {
        const { updateChannel, updateCheck, updateDownload } = db.getSettings('updates');
        return { channel: updateChannel, check: updateCheck ?? true, download: updateDownload ?? true };
      },
      changed: status => publish('updates.changed', status), found: () => system.notify('update'),
      log: (event, message, data) => logs.log(event === 'update.failed' ? 'warn' : 'info', event, message, data && { data }),
      openPage: url => shell.openExternal(url),
      async install(path, next) {
        if (!mainWindow || shutdown.exiting()) throw new Error('Window closed');
        const active = db.runs.overview().totals.running;
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'info', message: 'Установить «Поток» ' + releaseName(next) + '?',
          detail: 'Откроется окно с новой версией: перетащите «Поток» в «Программы», согласитесь на замену и запустите его снова. ' +
            'Сейчас приложение закроется.' + (active ? ' Идёт прогонов: ' + active + '. Они прервутся.' : '') + ' Данные в папке «Потока» сохранятся.',
          buttons: ['Позже', 'Закрыть и установить'], defaultId: 1, cancelId: 0,
        });
        if (response !== 1 || shutdown.exiting()) return;
        if (await shell.openPath(path)) throw new Error('Не удалось открыть установщик.');
        logs.log('info', 'update.install', 'Открыт установщик новой версии');
        // The Finder does not replace an application that is running.
        setTimeout(() => app.quit(), 1200);
      },
    });
    updates.start();
    const handlers = { ...createHandlers(db, () => tools?.clear()), ...connections.handlers, ...folders.handlers, ...branches.handlers, ...localHistoryHandlers(folders), ...telegram.handlers, ...browser.handlers, ...browserAgent.handlers, ...programs.handlers,
      'company.connections.check': (name: string) => checks.check(name, () => {
        const connection = db.companyConnections.get(name)?.connection;
        return connection?.kind === 'exchange' || connection?.kind === 'telegram' ? channels[connection.kind].check(connection) :
          observabilityConnection.safeParse(connection).success ? observed.check(name) : polled.check(name);
      }),
      // S7-12: read only, in the live and the training build. Profiles exist in the training build only:
      // the live build shows the skills loaded in Codex and changes nothing of what Codex gets.
      'extensions.usage': async ({ generation }: { generation: number }) => {
        const user = agent?.owner(generation);
        if (!user) throw new Error('Extensions unavailable');
        // The subscriptions of «Связь» are read through their own handler, with its owner check.
        const accounts = await (async () => manager.handlers['comms.accounts']?.({ generation }) ?? [])().catch(() => []);
        return extensionUsageOf({
          graphs: () => manager.graphs(),
          repositories: () => db.repos.list(),
          ...(profiles && { profiles: (project?: string) => profiles!.catalog(user, project === localProject.id ? undefined : project).entries
            .flatMap(({ row, details }) => [{ kind: row.kind, name: row.name, ready: row.status === 'builtin' || row.status === 'approved',
              skills: details?.kind === 'profile' ? details.skills : [], mcp: details?.kind === 'profile' ? details.mcp : [] }]) }),
          loadedSkills: () => loadedSkillNames(configReport().loaded),
          servers: () => { try { return servers?.scan(user).items ?? []; } catch { return []; } },
          chat: replay ? [] : ['personal'],
          connections: () => db.companyConnections.list().map(view => view.connection.name),
          comms: () => accounts,
          checks: checks.results,
        });
      }, ...transfer.handlers, ...upkeep.handlers, ...teams?.handlers, ...profiles?.handlers, ...servers?.handlers, ...external?.handlers, ...activity?.handlers, ...agent.handlers, ...memories.handlers, ...codexFiles, ...processes.handlers };
    // Monotonic timers stop while a laptop sleeps: check hourly and run once
    // per calendar day instead of after 24 hours of uptime.
    let upkeepDay = new Date().toDateString();
    dailyBackup = setInterval(() => {
      const today = new Date().toDateString();
      if (today === upkeepDay) return;
      upkeepDay = today;
      upkeep?.collect();
      activity?.daily();
      pendingBackup ??= db.backup()
        .catch(() => logs.log('error', 'backup.failed', 'Не удалось создать резервную копию настроек.'))
        .finally(() => { pendingBackup = undefined; });
    }, 60 * 60 * 1000);
    dailyBackup.unref();
    for (const channel of requestChannels) {
      ipcMain.handle(channel, async (event, ...args: unknown[]) => {
        if (shutdown.exiting() || upkeep?.resetting()) return ipcFailure('FORBIDDEN');
        const reply = await dispatch(event, mainWindow?.webContents, handlers, channel, args);
        if (!reply.ok) {
          logs.log('warn', 'ipc.rejected', 'Запрос отклонён', { data: { channel, code: reply.error.code } });
        } else if (!channel.startsWith('logs.') && channel !== 'browser.place') {
          logs.log('debug', 'ipc.completed', 'Запрос выполнен', { data: { channel } });
        }
        return reply;
      });
    }

    openWindow();
    app.on('activate', () => {
      if (!mainWindow) openWindow();
    });
    app.on('second-instance', () => {
      if (shutdown.exiting()) return;
      if (!mainWindow) openWindow();
      if (mainWindow?.isMinimized()) mainWindow.restore();
      mainWindow?.focus();
    });
  }

  void app.whenReady().then(() => {
    if (shutdown.exiting()) return;
    starting = initialize();
    return starting;
  }).catch(() => {
    logs.log('error', 'core.failed', 'Ошибка запуска приложения');
    if (!shutdown.exiting()) {
      dialog.showErrorBox('Поток', 'Не удалось подготовить приложение. Проверьте доступ к папке и версию базы данных.');
      app.quit();
    }
  });
}
