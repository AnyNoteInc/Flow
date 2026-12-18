import type { UpdatesStatus } from '@flow/shared';
import type { Handlers } from './gateway';

type Channel = UpdatesStatus['channel'];
type Check = (url: string) => Promise<string | undefined>;

export function updateFeed(base: string, channel: Channel) {
  if (!base) return;
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !['pilot', 'stable'].includes(channel)) throw new Error('Неверный сервер обновлений.');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + channel + '/';
  return url.href;
}

export function allowedUpdateRequest(feed: string, request: string) {
  try {
    const source = new URL(feed);
    const destination = new URL(request);
    return destination.protocol === 'https:' && destination.origin === source.origin &&
      !destination.username && !destination.password && destination.pathname.startsWith(source.pathname);
  } catch { return false; }
}

async function checkVersion(url: string) {
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.netSession.webRequest.onBeforeRequest(({ url: request }, reply) => {
    reply({ cancel: !allowedUpdateRequest(url, request) });
  });
  autoUpdater.logger = null;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.setFeedURL({ provider: 'generic', url });
  const check = await autoUpdater.checkForUpdates();
  if (!check) throw new Error('Сервис обновлений недоступен.');
  return check.isUpdateAvailable ? check.updateInfo.version : undefined;
}

// The renderer may select a channel, never an origin, path, or file name.
// Keep publisher credentials out of build-time configuration and user settings.
export function updates(version: string, base: string, read: () => Channel, check: Check = checkVersion): Handlers {
  let checking = false;
  const status = (): UpdatesStatus => ({ version, channel: read(), configured: !!updateFeed(base, read()) });
  return {
    'updates.status': status,
    'updates.check': async () => {
      const channel = read();
      const url = updateFeed(base, channel);
      if (!url || checking) throw new Error('Проверка недоступна.');
      checking = true;
      try {
        const availableVersion = await check(url);
        if (channel !== read()) throw new Error('Канал изменился.');
        return { ...status(), availableVersion };
      } finally { checking = false; }
    },
  };
}
