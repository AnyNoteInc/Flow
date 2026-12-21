import { z } from 'zod';
import {
  telegramCursor, type ChannelFailure, type ChannelPage, type CommPost, type TelegramAnswer, type TelegramChat, type TelegramConnection,
  type TelegramLogin,
} from '@flow/shared';
import type { Channel } from './company-channel.js';
import { openTelegram, telegramFailure, TelegramOffline, type Keychain, type TdFactory, type TelegramAccount } from './telegram-account.js';

// S6-17.5b: Telegram as one channel process. The settings sign in and pick chats; the core reads
// pages after its position and hands over approved replies. The position names the account it was
// read for: message ids belong to one account, so another one starts over.

/** Why a channel stopped, in the words of `channelFailure`. */
export class ChannelStop extends Error {
  constructor(readonly reason: ChannelFailure, readonly retryAfterSeconds?: number) { super('Channel stopped: ' + reason); }
}
export interface TelegramChannel extends Channel {
  login(answer?: TelegramAnswer): Promise<TelegramLogin>;
  chats(): Promise<TelegramChat[]>;
  leave(): Promise<{ remote: boolean }>;
}
const saved = z.strictObject({ account: z.string().regex(/^[1-9][0-9]{0,18}$/), chats: telegramCursor });
const signedOut = new Set<TelegramLogin['step']>(['closing', 'closed']);

export function telegramChannel(connection: TelegramConnection, options: {
  home: string; keychain: Keychain; factory: () => TdFactory; version: string;
  changed: () => void; revised: (post: CommPost) => void; waitMs?: number; answerTimeoutMs?: number; pageLimit?: number;
}): TelegramChannel {
  const { waitMs = 10_000 } = options;
  let account: TelegramAccount | undefined;
  // An edit of a message that is still on its way to the core waits for the page that brings it.
  let reading = false;
  let revisions: CommPost[] = [];

  async function opened() {
    // Telegram ended the session from another device: TDLib closed its client, a new one asks to sign in.
    if (account && signedOut.has(account.login().step)) {
      await until(account, login => login.step === 'closed');
      await account.close();
      account = undefined;
    }
    if (account) return account;
    let factory: TdFactory;
    try { factory = options.factory(); } catch { throw new ChannelStop('incompatible'); }
    let next: TelegramAccount;
    const keychain: Keychain = {
      read: name => options.keychain.read(name).catch(() => { throw new ChannelStop('keychain'); }),
      write: (name, value) => options.keychain.write(name, value).catch(() => { throw new ChannelStop('keychain'); }),
      remove: name => options.keychain.remove(name),
    };
    try {
      next = await openTelegram({ connection, home: options.home, keychain, factory, version: options.version,
        ...(options.answerTimeoutMs && { answerTimeoutMs: options.answerTimeoutMs }), ...(options.pageLimit && { pageLimit: options.pageLimit }) });
    } catch (error) { throw error instanceof ChannelStop ? error : new ChannelStop('credentials'); }
    next.onChange(change => {
      if (account !== next) return;
      if ('chat' in change) options.changed();
      else if (reading) revisions.push(change.post);
      else options.revised(change.post);
    });
    account = next;
    return next;
  }
  /** Waits for a step, or for what the account says after `waitMs`. */
  function until(target: TelegramAccount, reached: (login: TelegramLogin) => boolean) {
    if (reached(target.login())) return Promise.resolve(target.login());
    return new Promise<TelegramLogin>(resolve => {
      const timer = setTimeout(() => resolve(target.login()), waitMs);
      target.onLogin(login => { if (reached(login)) { clearTimeout(timer); resolve(login); } });
    });
  }
  const settled = (target: TelegramAccount) => until(target, login => login.step !== 'starting' && login.step !== 'closing');
  async function signedIn() {
    const target = await opened();
    const { step } = await settled(target);
    if (step === 'starting') throw new ChannelStop('unreachable');
    if (step !== 'ready' || !target.account()) throw new ChannelStop('signin');
    return target;
  }
  async function guarded<T>(work: () => Promise<T>) {
    try { return await work(); } catch (error) {
      if (error instanceof ChannelStop) throw error;
      if (error instanceof TelegramOffline) throw new ChannelStop('unreachable');
      const { code, wait } = telegramFailure(error);
      if (wait || code === 429) throw new ChannelStop('unreachable', wait);
      throw new ChannelStop(code === 401 ? 'signin' : code === 500 ? 'unreachable' : 'incompatible');
    }
  }

  return {
    read: after => guarded(async (): Promise<ChannelPage> => {
      const target = await signedIn(), me = target.account()!;
      const position = after === null ? undefined : saved.parse(JSON.parse(after));
      if (position && position.account !== me) throw new ChannelStop('account');
      reading = true;
      try {
        const { next, posts, more } = await target.read(position?.chats ?? null);
        return { next: JSON.stringify({ account: me, chats: next }), more, posts };
      } finally {
        const waiting = revisions;
        revisions = [];
        reading = false;
        // After the answer: the worker posts the page before this runs.
        if (waiting.length) setImmediate(() => { for (const post of waiting) options.revised(post); });
      }
    }),
    async send(job, deliver) {
      // Nothing leaves before the account is ready, so a refusal here is certain.
      const target = await signedIn().catch(() => undefined);
      return target ? target.send(job, deliver) : deliver ? 'failed' : 'unknown';
    },
    async check() {
      const checkedAt = new Date().toISOString();
      try { await signedIn(); return { name: connection.name, result: 'ok', checkedAt }; }
      catch (error) {
        const reason = error instanceof ChannelStop ? error.reason : 'incompatible';
        return { name: connection.name, checkedAt, result: reason === 'unreachable' || reason === 'incompatible' ? reason : 'credentials' };
      }
    },
    login: answer => guarded(async () => {
      const target = await opened();
      const before = await settled(target);
      if (!answer || answer.step !== before.step) return before;
      const after = await target.submit(answer);
      // A refused answer says so at once; an accepted one moves TDLib to its next step.
      if (after !== before) return settled(target);
      return until(target, login => login !== before && login.step !== 'starting');
    }),
    chats: () => guarded(async () => (await signedIn()).chats()),
    leave: () => guarded(async () => {
      const target = await opened();
      await settled(target);
      account = undefined;
      return target.logOut();
    }),
  };
}
