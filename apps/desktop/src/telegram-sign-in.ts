import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { databaseKeyName, telegramFolder } from '@flow/integrations';
import type { ServiceConnection, TelegramAnswer, TelegramChatList, TelegramConnection, TelegramSession } from '@flow/shared';
import { ChannelError, type ChannelProcess } from './channel-process';
import type { Handlers } from './gateway';
import type { Vault } from './secrets';

/**
 * S6-17.5b: signing in to Telegram from the settings. The steps come from TDLib in its own process;
 * the core only passes the answers on. Leaving ends the session on Telegram, when it can be
 * reached, and deletes its database and key from this Mac either way.
 */
export function telegramSessions({ home, channel, connection, vault, changed }: {
  home: string; channel: Pick<ChannelProcess, 'login' | 'chats' | 'leave' | 'stop'>; vault: Pick<Vault, 'remove'>;
  /** The saved connection by its name. */
  connection: (name: string) => ServiceConnection | undefined;
  /** The account signed in, or its session ended. */
  changed: (connection: TelegramConnection, state: 'ready' | 'left') => void;
}) {
  function saved(name: string) {
    const found = connection(name);
    if (found?.kind !== 'telegram') throw new Error('Unknown connection');
    return found;
  }
  const reason = (error: unknown) => error instanceof ChannelError && error.reason ? error.reason : 'incompatible' as const;
  async function session(name: string, answer?: TelegramAnswer): Promise<TelegramSession> {
    const target = saved(name);
    try {
      const login = await channel.login(target, answer);
      if (answer && login.step === 'ready') changed(target, 'ready');
      return { ok: true, login };
    } catch (error) { return { ok: false, reason: reason(error) }; }
  }
  /** Ends the session of a connection, saved or just removed. */
  async function leave(target: TelegramConnection) {
    const folder = telegramFolder(home, target.name);
    const exists = await lstat(folder).then(() => true, () => false);
    if (!exists) { channel.stop(); return { remote: true }; }
    const { remote } = await channel.leave(target).catch(() => ({ remote: false }));
    channel.stop();
    // The process deletes both itself; this is for the one that could not.
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    await vault.remove(databaseKeyName(target.name)).catch(() => undefined);
    return { remote };
  }
  /** Sessions whose connection is gone, for example after a quit in the middle of its removal. */
  async function sweep(names: readonly string[]) {
    const kept = new Set(names.map(name => basename(telegramFolder(home, name))));
    const root = dirname(telegramFolder(home, 'any'));
    if (!await lstat(root).then(info => info.isDirectory(), () => false)) return;
    for (const entry of await readdir(root)) {
      if (/^[0-9a-f]{24}$/.test(entry) && !kept.has(entry)) await rm(join(root, entry), { recursive: true, force: true });
    }
  }
  const handlers: Handlers = {
    'company.telegram.session': (name: string) => session(name),
    'company.telegram.answer': ({ name, answer }: { name: string; answer: TelegramAnswer }) => session(name, answer),
    'company.telegram.chats': async (name: string): Promise<TelegramChatList> => {
      const target = saved(name);
      try { return { ok: true, chats: await channel.chats(target) }; } catch (error) { return { ok: false, reason: reason(error) }; }
    },
    'company.telegram.logOut': async (name: string) => {
      const target = saved(name);
      const result = await leave(target);
      changed(target, 'left');
      return result;
    },
  };
  return { handlers, leave, sweep };
}
