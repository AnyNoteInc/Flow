import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { app, dialog, shell, systemPreferences } from 'electron';
import { desktopBundles, type AuthStatus, type ComputerPlugin, type ComputerUseStatus, type HostMessage } from '@flow/shared';
import type { SessionLogger } from '@flow/logging';
import type { AgentCommand } from './agent-memory';
import type { Handlers } from './gateway';
import { assessComputerUse } from './readiness';

interface Options {
  logs: SessionLogger;
  account: () => AuthStatus;
  refreshAccount: () => Promise<AuthStatus>;
  generation: () => number;
  busy: () => boolean;
  invoke: (command: AgentCommand, timeout: number) => Promise<HostMessage>;
  publish: (status: ComputerUseStatus) => void;
}

const preferenceUrls = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};

function inspect(account: AuthStatus, plugin?: ComputerPlugin): ComputerUseStatus {
  const simulated = account.mode === 'replay';
  const os = process.platform;
  const platform = os === 'darwin' || os === 'win32' || os === 'linux' ? os : 'other';
  const catalog = simulated || (platform === 'darwin' && desktopBundles.some(bundle =>
    existsSync(join(bundle, 'Contents/Resources/plugins/openai-bundled/.agents/plugins/marketplace.json'))));
  let screenRecording = simulated;
  let accessibility = simulated;
  if (!simulated && platform === 'darwin' && account.mode !== 'smoke') {
    // These methods check this process's grants. They never prompt or capture any media.
    try { screenRecording = systemPreferences.getMediaAccessStatus('screen') === 'granted'; } catch { /* denied */ }
    try { accessibility = systemPreferences.isTrustedAccessibilityClient(false); } catch { /* denied */ }
  }
  return assessComputerUse({ account, platform, plugin, catalog, screenRecording, accessibility });
}

export function monitorComputer(options: Options) {
  let last: ComputerUseStatus | undefined;
  let pending: Promise<ComputerUseStatus> | undefined;
  let installing: Promise<ComputerUseStatus> | undefined;
  let closed = false;

  function emit(plugin?: ComputerPlugin) {
    const next = inspect(options.account(), plugin);
    if (!closed && !isDeepStrictEqual(next, last)) {
      last = next;
      if (!next.simulated && plugin) {
        const { reason, mcpReady, accessibility, screenRecording } = next;
        options.logs.log('info', 'computer.status', 'Состояние Computer Use изменилось', {
          source: 'codex-host', data: { reason, mcpReady, accessibility, screenRecording },
        });
      }
      options.publish(next);
    }
    return next;
  }
  async function read() {
    const account = await options.refreshAccount();
    if (closed || !account.available || account.mode === 'smoke' ||
        account.method !== 'chatgpt' || account.provider === 'internal' ||
        !['darwin', 'win32'].includes(process.platform)) return emit();
    const epoch = options.generation();
    const result = await options.invoke({ method: 'computerStatus' }, 40_000);
    return emit(epoch === options.generation() && result.type === 'computer' ? result.plugin : undefined);
  }
  function refresh() {
    return pending ??= read().finally(() => { pending = undefined; });
  }
  function status() {
    // Only the initiating install request should fail. Observers share a
    // fresh inspection after failure, preserving the specific plugin state.
    return installing ? installing.catch(() => refresh()) : refresh();
  }
  async function install() {
    if (closed || options.busy()) throw new Error('Установка недоступна.');
    const before = await refresh();
    if (!before.canInstall || options.busy() || closed) throw new Error('Установка недоступна.');
    const epoch = options.generation();
    if (!before.simulated) {
      const reload = before.reason === 'server';
      const { response } = await dialog.showMessageBox({
        type: 'question', message: reload ? 'Перезагрузить MCP-серверы Codex?' : 'Установить Computer Use?',
        detail: reload ? 'Codex повторно подключит инструменты профиля «Потока».' :
          'Codex установит плагин из подписанного приложения OpenAI в профиль «Потока». Доступ к экрану и управлению компьютером настраивается отдельно в macOS.',
        buttons: ['Отмена', reload ? 'Перезагрузить' : 'Установить'], defaultId: 0, cancelId: 0,
      });
      if (response !== 1) return before;
    }
    if (closed || epoch !== options.generation() || options.busy() || options.account().method !== 'chatgpt') {
      throw new Error('Сеанс изменился.');
    }
    const result = await options.invoke({ method: before.reason === 'server' ? 'computerReload' : 'computerInstall' }, 225_000);
    if (epoch !== options.generation() || result.type !== 'computer') {
      options.logs.log('warn', 'computer.install.failed', 'Не удалось подключить Computer Use', { source: 'codex-host' });
      throw new Error('Ошибка установки.');
    }
    options.logs.log('info', 'computer.install', 'Статус плагина Computer Use обновлён', { source: 'codex-host' });
    return emit(result.plugin);
  }
  function check() {
    if (!closed) void status().catch(() => {
      if (!closed && (!last || !options.account().available)) emit();
    });
  }
  const handlers: Handlers = {
    'computerUse.status': status,
    'computerUse.install': () => installing ??= install().finally(() => { installing = undefined; }),
    'computerUse.openSettings': async permission => {
      if (process.platform !== 'darwin' || options.account().mode !== 'live') throw new Error('Недоступно.');
      await shell.openExternal(preferenceUrls[permission]);
      return null;
    },
  };
  const timer = setInterval(check, 30_000);
  timer.unref();
  app.on('browser-window-focus', check);
  setImmediate(check);
  return {
    handlers, status, installing: () => !!installing,
    close() {
      closed = true;
      clearInterval(timer);
      app.off('browser-window-focus', check);
    },
  };
}
