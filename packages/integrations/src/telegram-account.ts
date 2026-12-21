import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  commDispatch, commPost, commReceipt, commText, telegramAnswer, telegramChat, telegramCursor, telegramLogin,
  type CommDispatch, type CommOutcome, type CommPost, type TelegramAnswer, type TelegramChat, type TelegramConnection,
  type CommLimits, type TelegramCursor, type TelegramLogin,
} from '@flow/shared';

// Telegram under the user's own account (S6-11, decisions.md#s6-11). TDLib keeps the session in
// ~/.flow/state/telegram/<connection>/, sealed with a random database key that lives only in the
// keychain of the OS. Logging out deletes both. The phone number, code and password pass straight
// to TDLib: they are never stored, logged or returned.

/** The narrow part of a tdl client that «Поток» uses. 64-bit ids fit in int53 and stay numbers. */
export type TdObject = { _: string; [key: string]: unknown };
export interface TdClient {
  on(event: 'update', listener: (update: TdObject) => void): void;
  invoke(request: TdObject): Promise<TdObject>;
  close(): Promise<void>;
}
export interface TdOptions {
  apiId: number; apiHash: string; databaseDirectory: string; filesDirectory: string; databaseEncryptionKey: string;
  useTestDc: false;
  tdlibParameters: {
    use_file_database: boolean; use_chat_info_database: boolean; use_message_database: boolean; use_secret_chats: boolean;
    system_language_code: string; device_model: string; system_version: string; application_version: string;
  };
}
export type TdFactory = (options: TdOptions) => TdClient;
/** The OS keychain, by secret name (`${secret:name}`). */
export interface Keychain {
  read(name: string): Promise<string | undefined>;
  write(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** How often approved replies may leave: a person's pace, well under Telegram's own limits. */
export const telegramLimits: CommLimits = { account: { max: 10, windowMs: 60_000 }, chat: { max: 4, windowMs: 60_000 } };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export const telegramFolder = (home: string, name: string) => join(home, 'state', 'telegram', sha('telegram:' + name).slice(0, 24));
export const databaseKeyName = (name: string) => 'telegram-db.' + name;
const secretOf = (ref: string) => ref.slice(9, -1);
function folder(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Unexpected Telegram folder');
}

export function telegramFailure(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === 'string' ? message : '';
  const wait = /retry after (\d{1,6})/i.exec(text)?.[1] ?? /^FLOOD_WAIT_(\d{1,6})$/.exec(text)?.[1];
  return { code: typeof code === 'number' ? code : 0, text, wait: wait ? Math.min(86400, Math.max(1, Number(wait))) : undefined };
}
const name = (user: TdObject | undefined) => `${user?.first_name ?? ''} ${user?.last_name ?? ''}`.replace(/\s+/g, ' ').trim();
function label(value: string, fallback: string, max = 180) {
  const text = [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim();
  return text && !text.includes('://') && commText.safeParse(text).success ? text : fallback;
}

export interface TelegramPage { next: TelegramCursor; baseline: boolean; posts: CommPost[]; more: boolean }
/** Telegram did not answer in time, or this Mac is offline. */
export class TelegramOffline extends Error { constructor() { super('Telegram is out of reach'); } }
export interface TelegramAccount {
  login(): TelegramLogin;
  /** The id of the signed-in account. */
  account(): string | undefined;
  onLogin(listener: (login: TelegramLogin) => void): void;
  submit(answer: TelegramAnswer): Promise<TelegramLogin>;
  /** Chats to choose from in the settings. */
  chats(): Promise<TelegramChat[]>;
  /** New messages of the chosen chats since the cursor; a chat new to the cursor starts at its latest message. */
  read(cursor: TelegramCursor | null): Promise<TelegramPage>;
  /** A chosen chat has a new message: read it. An edit or deletion of a message already read: store this revision. */
  onChange(listener: (change: { chat: string } | { post: CommPost }) => void): void;
  send(job: CommDispatch, deliver: boolean): Promise<CommOutcome>;
  /** Ends the session on Telegram, when it can, and deletes it from this Mac either way. */
  logOut(): Promise<{ remote: boolean }>;
  close(): Promise<void>;
}

export async function openTelegram(input: {
  connection: TelegramConnection; home: string; keychain: Keychain; factory: TdFactory; version: string; now?: () => number;
  sendTimeoutMs?: number; answerTimeoutMs?: number; pageLimit?: number;
}): Promise<TelegramAccount> {
  const { connection, home, keychain, factory, now = Date.now, sendTimeoutMs = 30000, answerTimeoutMs = 30000, pageLimit = 500 } = input;
  const root = telegramFolder(home, connection.name);
  const keyName = databaseKeyName(connection.name);
  const apiHash = await keychain.read(secretOf(connection.apiHash));
  if (!apiHash || !/^[0-9a-f]{32}$/.test(apiHash)) throw new Error('Telegram api_hash is missing');
  let key = await keychain.read(keyName);
  if (!key) {
    // Without its key the old database cannot be opened: start a new session.
    rmSync(root, { recursive: true, force: true });
    key = randomBytes(32).toString('base64');
    await keychain.write(keyName, key);
  }
  folder(join(root, 'outbox'));
  const client = factory({
    apiId: connection.apiId, apiHash, databaseDirectory: join(root, 'db'), filesDirectory: join(root, 'files'),
    databaseEncryptionKey: key, useTestDc: false,
    tdlibParameters: { use_file_database: false, use_chat_info_database: true, use_message_database: true, use_secret_chats: false,
      system_language_code: 'ru', device_model: 'Поток', system_version: 'macOS', application_version: input.version },
  });

  let login: TelegramLogin = { step: 'starting' };
  let me: number | undefined;
  const loginListeners: Array<(login: TelegramLogin) => void> = [];
  const changeListeners: Array<(change: { chat: string } | { post: CommPost }) => void> = [];
  const sending = new Map<number, (update: TdObject) => void>();
  const early = new Map<number, TdObject>();
  const known = new Map<string, CommPost>();
  const people = new Map<number, string>();
  const rooms = new Map<number, { title: string; private: boolean }>();
  const chosen = new Set(connection.chats);
  let closed = false;
  let listed = false;
  /** TDLib's word on its connection; it says nothing before the first one. */
  let online: string | undefined;

  /** A request whose answer needs the network waits for it as long as TDLib lets it. «Поток» does not. */
  function ask(request: TdObject): Promise<TdObject> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new TelegramOffline()), answerTimeoutMs);
      client.invoke(request).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
  function set(next: TelegramLogin) {
    login = telegramLogin.parse(next);
    for (const listener of loginListeners) listener(login);
  }
  async function authorized(state: TdObject) {
    switch (state._) {
      case 'authorizationStateWaitTdlibParameters': return set({ step: 'starting' });
      case 'authorizationStateWaitPhoneNumber': return set({ step: 'phone' });
      case 'authorizationStateWaitCode': {
        const type = (state.code_info as { type?: { _?: string; length?: number } } | undefined)?.type;
        const via = type?._ === 'authenticationCodeTypeTelegramMessage' ? 'app' : /Sms/.test(type?._ ?? '') ? 'sms' :
          type?._ === 'authenticationCodeTypeCall' ? 'call' : 'other';
        const length = Number.isInteger(type?.length) && type!.length! >= 1 && type!.length! <= 16 ? type!.length : undefined;
        return set({ step: 'code', via, ...(length && { length }) });
      }
      case 'authorizationStateWaitPassword': {
        const hint = label(String(state.password_hint ?? ''), '', 64);
        return set({ step: 'password', ...(hint && { hint }) });
      }
      case 'authorizationStateWaitRegistration': return set({ step: 'unsupported', reason: 'registration' });
      case 'authorizationStateWaitEmailAddress': case 'authorizationStateWaitEmailCode':
        return set({ step: 'unsupported', reason: 'email' });
      case 'authorizationStateWaitOtherDeviceConfirmation': return set({ step: 'unsupported', reason: 'other-device' });
      case 'authorizationStateReady': {
        const user = await client.invoke({ _: 'getMe' });
        me = Number(user.id);
        people.set(me, name(user));
        return set({ step: 'ready', user: label(name(user), 'Telegram', 128) });
      }
      case 'authorizationStateLoggingOut': case 'authorizationStateClosing': return set({ step: 'closing' });
      case 'authorizationStateClosed': return set({ step: 'closed' });
      default: return set({ step: 'unsupported', reason: 'other' });
    }
  }
  client.on('update', update => {
    if (closed) return;
    if (update._ === 'error') {
      // TDLib could not open its database (a wrong key) or the client failed: sign in again.
      set({ step: 'unsupported', reason: 'other' });
    } else if (update._ === 'updateAuthorizationState') {
      void authorized(update.authorization_state as TdObject).catch(() => set({ step: 'unsupported', reason: 'other' }));
    } else if (update._ === 'updateConnectionState') {
      online = String((update.state as TdObject | undefined)?._ ?? '');
    } else if (update._ === 'updateMessageSendSucceeded' || update._ === 'updateMessageSendFailed') {
      const id = Number(update.old_message_id);
      const waiting = sending.get(id);
      if (waiting) waiting(update);
      else { early.set(id, update); if (early.size > 100) early.delete(early.keys().next().value!); }
    } else if (update._ === 'updateNewMessage') {
      const chat = String((update.message as TdObject | undefined)?.chat_id);
      if (chosen.has(chat)) for (const listener of changeListeners) listener({ chat });
    } else if (update._ === 'updateMessageContent') {
      const prior = known.get(update.chat_id + ':' + update.message_id);
      const next = prior && content(update.new_content as TdObject);
      if (prior && next && (next.text !== prior.text || next.kind !== prior.kind)) remember({ ...prior, ...next, revision: prior.revision + 1 });
    } else if (update._ === 'updateDeleteMessages' && update.is_permanent === true) {
      for (const id of (update.message_ids as unknown[]) ?? []) {
        const prior = known.get(update.chat_id + ':' + id);
        if (prior && prior.kind !== 'deleted') remember({ ...prior, kind: 'deleted', text: 'Сообщение удалено', revision: prior.revision + 1 });
      }
    }
  });
  function remember(post: CommPost) {
    const parsed = commPost.parse(post);
    if (parsed.target.channel !== 'telegram' || parsed.self) return;
    known.set(parsed.target.chat + ':' + parsed.externalId, parsed);
    if (known.size > 5000) known.delete(known.keys().next().value!);
    if (post.revision > 1) for (const listener of changeListeners) listener({ post: parsed });
  }

  function content(value: TdObject | undefined): Pick<CommPost, 'text' | 'kind'> | undefined {
    if (value?._ !== 'messageText') return { kind: 'manual', text: 'Сообщение без текста: фото, файл, стикер или опрос. Откройте его в Telegram.' };
    const raw = String((value.text as { text?: unknown } | undefined)?.text ?? '').replace(/\r\n?/g, '\n')
      .replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' ? char : '').trim();
    const text = raw.length > 4000 ? [...raw].slice(0, 3999).join('').trimEnd() + '…' : raw;
    return text && commText.safeParse(text).success ? { kind: 'message', text } :
      { kind: 'manual', text: 'Нужна ручная проверка. Текст сообщения не показан, откройте его в Telegram.' };
  }
  async function person(id: number) {
    if (!people.has(id)) people.set(id, name(await ask({ _: 'getUser', user_id: id }).catch(() => undefined)));
    return people.get(id)!;
  }
  /** TDLib answers `getChat` from its database, but only for a chat it has already listed. */
  async function room(id: number): Promise<{ last?: number } | undefined> {
    let chat: TdObject;
    try { chat = await ask({ _: 'getChat', chat_id: id }); }
    catch (error) {
      if (error instanceof TelegramOffline) throw error;
      if (!listed) { await loadChats(); return room(id); }
      if (telegramFailure(error).code !== 400 && telegramFailure(error).code !== 404) throw error;
      // The account left this chat: the others are still read.
      return undefined;
    }
    rooms.set(id, { title: String(chat.title ?? ''), private: (chat.type as TdObject | undefined)?._ === 'chatTypePrivate' });
    const last = Number((chat.last_message as TdObject | undefined)?.id);
    return Number.isSafeInteger(last) ? { last } : {};
  }
  async function loadChats() {
    listed = true;
    for (let i = 0; i < 10; i++) {
      try { await ask({ _: 'loadChats', chat_list: { _: 'chatListMain' }, limit: 100 }); }
      catch (error) { if (telegramFailure(error).code === 404) break; listed = false; throw error; }
    }
  }
  async function toPost(message: TdObject): Promise<CommPost | undefined> {
    const sender = message.sender_id as { _?: string; user_id?: number } | undefined;
    if (sender?._ !== 'messageSenderUser' || !Number.isSafeInteger(sender.user_id) || sender.user_id! <= 0) return;
    const chat = Number(message.chat_id), id = String(message.id), self = message.is_outgoing === true;
    const body = content(message.content as TdObject);
    if (!body || !/^[1-9][0-9]{0,18}$/.test(id)) return;
    const place = rooms.get(chat);
    // The person's own message continues the conversation it answers: the private chat, or in a group
    // the one with the author of the message it replies to. Other words of theirs in a group are not kept.
    const answered = (message.reply_to as { message_id?: number } | undefined)?.message_id;
    const other = !self ? String(sender.user_id) : place?.private ? String(chat) : peerOf(known.get(chat + ':' + answered));
    if (!other) return;
    const author = label(await person(sender.user_id!), 'Собеседник');
    const parsed = commPost.safeParse({
      target: { channel: 'telegram', connection: connection.name, chat: String(chat), peer: other, replyTo: id },
      externalId: id, revision: 1, at: Number(message.date) * 1000, author, actor: 'tg-' + sender.user_id,
      subject: label(place?.title ?? '', 'Telegram'), self, ...body,
    });
    return parsed.success ? parsed.data : undefined;
  }
  const peerOf = (post?: CommPost) => post?.target.channel === 'telegram' ? post.target.peer : undefined;
  async function newest(chat: number, after: bigint, pages = 10) {
    const found = new Map<string, TdObject>();
    let from = 0;
    for (let page = 0; page < pages; page++) {
      const answer = await ask({ _: 'getChatHistory', chat_id: chat, from_message_id: from, offset: 0, limit: 50, only_local: false });
      const messages = ((answer.messages as TdObject[] | undefined) ?? []).filter(message => BigInt(Number(message.id)) > after);
      const fresh = messages.filter(message => !found.has(String(message.id)));
      for (const message of fresh) found.set(String(message.id), message);
      const oldest = Math.min(...((answer.messages as TdObject[] | undefined) ?? []).map(message => Number(message.id)));
      if (!fresh.length || !Number.isFinite(oldest) || BigInt(oldest) <= after) break;
      from = oldest;
    }
    return [...found.values()].sort((a, b) => Number(a.id) - Number(b.id));
  }
  const ready = () => { if (login.step !== 'ready') throw new Error('Telegram is not signed in'); };

  // A reply's journal: the intent is written before sendMessage, the result after. A reply with an
  // intent but no result is never sent again: it is looked for in the chat instead.
  const journal = (operation: string, kind: 'intent' | 'sent') => join(root, 'outbox', sha(operation).slice(0, 32) + '.' + kind + '.json');
  function note(path: string, value: unknown) {
    const fd = openSync(path, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  }
  function recall(path: string) {
    try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; } catch { return undefined; }
  }

  const account: TelegramAccount = {
    login: () => login,
    account: () => login.step === 'ready' && me ? String(me) : undefined,
    onLogin(listener) { loginListeners.push(listener); },
    async submit(raw) {
      const answer = telegramAnswer.parse(raw);
      if (answer.step !== login.step) return login;
      const step = login.step;
      try {
        if (answer.step === 'phone') await client.invoke({ _: 'setAuthenticationPhoneNumber', phone_number: answer.phone,
          settings: { _: 'phoneNumberAuthenticationSettings', allow_flash_call: false, allow_missed_call: false,
            is_current_phone_number: false, has_unknown_phone_number: false, allow_sms_retriever_api: false, authentication_tokens: [] } });
        else if (answer.step === 'code') await client.invoke({ _: 'checkAuthenticationCode', code: answer.code });
        else await client.invoke({ _: 'checkAuthenticationPassword', password: answer.password });
        return login;
      } catch (error) {
        const { code, text, wait } = telegramFailure(error);
        const reason = code === 429 || wait ? 'flood' : /PHONE_NUMBER/.test(text) ? 'phone' : /PHONE_CODE_EXPIRED/.test(text) ? 'expired' :
          /PHONE_CODE|CODE_INVALID/.test(text) ? 'code' : /PASSWORD/.test(text) ? 'password' : 'failed';
        if (login.step === step) set({ ...login, error: reason, ...(wait && { retryAt: now() + wait * 1000 }) } as TelegramLogin);
        return login;
      }
    },
    async chats() {
      ready();
      await loadChats();
      const { chat_ids: ids } = await ask({ _: 'getChats', chat_list: { _: 'chatListMain' }, limit: 200 }) as { chat_ids?: number[] };
      const list: TelegramChat[] = [];
      for (const id of ids ?? []) {
        const chat = await ask({ _: 'getChat', chat_id: id });
        const type = chat.type as { _?: string; user_id?: number; is_channel?: boolean } | undefined;
        let kind: TelegramChat['kind'] | undefined;
        if (type?._ === 'chatTypePrivate' && type.user_id !== me) {
          const user = await ask({ _: 'getUser', user_id: type.user_id });
          kind = (user.type as { _?: string } | undefined)?._ === 'userTypeBot' ? undefined : 'private';
        } else if (type?._ === 'chatTypeBasicGroup' || (type?._ === 'chatTypeSupergroup' && !type.is_channel)) kind = 'group';
        const item = kind && telegramChat.safeParse({ id: String(id), title: label(String(chat.title ?? ''), 'Без названия'), kind });
        if (item?.success) list.push(item.data);
      }
      return list;
    },
    async read(saved) {
      ready();
      const cursor: TelegramCursor = {};
      const previous = telegramCursor.safeParse(saved).success ? saved! : {};
      const posts: CommPost[] = [];
      let baseline = true, more = false;
      // Without a connection TDLib answers from its database: that would look like «no new messages».
      for (let wait = 0; online && online !== 'connectionStateReady' && wait < answerTimeoutMs; wait += 100) await new Promise(resolve => setTimeout(resolve, 100));
      if (online && online !== 'connectionStateReady' && online !== 'connectionStateUpdating') throw new TelegramOffline();
      for (const chat of connection.chats) {
        const last = previous[chat];
        if (last !== undefined) { baseline = false; cursor[chat] = last; }
        // A long absence is read in several pages: a chat left for the next one keeps its position.
        if (posts.length >= pageLimit && last !== undefined) { more = true; continue; }
        const known = await room(Number(chat));
        if (!known) continue;
        if (last === undefined) {
          const latest = await newest(Number(chat), 0n, 1);
          cursor[chat] = String(Math.max(0, ...latest.map(message => Number(message.id))));
          continue;
        }
        if (known.last !== undefined && known.last <= Number(last)) continue;
        const messages = await newest(Number(chat), BigInt(last));
        cursor[chat] = String(Math.max(Number(last), ...messages.map(message => Number(message.id))));
        for (const message of messages) {
          const post = await toPost(message);
          if (post) { remember(post); posts.push(post); }
        }
      }
      return { next: telegramCursor.parse(cursor), baseline: baseline && connection.chats.length > 0, posts, more };
    },
    onChange(listener) { changeListeners.push(listener); },
    async send(input, deliver) {
      const valid = commDispatch.safeParse(input);
      const job = valid.success ? valid.data : undefined;
      const target = job?.target.channel === 'telegram' ? job.target : undefined;
      if (!job || !target || target.connection !== connection.name || !chosen.has(target.chat)) return deliver ? 'failed' : 'unknown';
      const receipt = (message: string, at: number) => {
        const parsed = commReceipt.safeParse({ operation: job.operation, digest: job.digest, target, message, at });
        return parsed.success ? parsed.data : 'unknown';
      };
      const done = recall(journal(job.operation, 'sent'));
      if (done) return receipt(String(done.message), Number(done.at));
      const intent = recall(journal(job.operation, 'intent'));
      try {
        if (intent) {
          if (intent.digest !== job.digest || login.step !== 'ready') return 'unknown';
          // The first attempt may have gone out: find it among our own replies since it was made.
          const since = Number(intent.at) - 60000;
          const answer = await ask({ _: 'getChatHistory', chat_id: Number(target.chat), from_message_id: 0, offset: 0, limit: 50, only_local: false });
          const match = ((answer.messages as TdObject[] | undefined) ?? []).find(message => message.is_outgoing === true &&
            Number(message.date) * 1000 >= since && (message.reply_to as { message_id?: number } | undefined)?.message_id === Number(target.replyTo) &&
            content(message.content as TdObject)?.text === job.text);
          if (!match) return 'unknown';
          note(journal(job.operation, 'sent'), { message: String(match.id), at: Number(match.date) * 1000 });
          return receipt(String(match.id), Number(match.date) * 1000);
        }
        if (!deliver) return 'unknown';
        if (login.step !== 'ready') return 'failed';
        note(journal(job.operation, 'intent'), { at: now(), digest: job.digest });
      } catch { return 'unknown'; }
      let temporary: number;
      try {
        const sent = await client.invoke({
          _: 'sendMessage', chat_id: Number(target.chat),
          reply_to: { _: 'inputMessageReplyToMessage', message_id: Number(target.replyTo) },
          input_message_content: { _: 'inputMessageText', text: { _: 'formattedText', text: job.text, entities: [] },
            link_preview_options: { _: 'linkPreviewOptions', is_disabled: true }, clear_draft: false },
        });
        temporary = Number(sent.id);
      } catch (error) {
        // TDLib refused before sending: nothing went out, the intent is withdrawn.
        rmSync(journal(job.operation, 'intent'), { force: true });
        const { wait } = telegramFailure(error);
        return wait ? { retryAt: now() + wait * 1000 } : 'failed';
      }
      const update = early.get(temporary) ?? await new Promise<TdObject | undefined>(resolve => {
        const timer = setTimeout(() => resolve(undefined), sendTimeoutMs);
        sending.set(temporary, result => { clearTimeout(timer); resolve(result); });
      });
      sending.delete(temporary);
      early.delete(temporary);
      if (update?._ !== 'updateMessageSendSucceeded' && update?._ !== 'updateMessageSendFailed') return 'unknown';
      const message = update.message as TdObject;
      if (update._ === 'updateMessageSendFailed') {
        rmSync(journal(job.operation, 'intent'), { force: true });
        const { wait } = telegramFailure(update.error);
        return wait ? { retryAt: now() + wait * 1000 } : 'failed';
      }
      const id = String(message.id), at = Number(message.date) * 1000;
      try { note(journal(job.operation, 'sent'), { message: id, at }); } catch { /* The intent still finds it. */ }
      return receipt(id, at);
    },
    async logOut() {
      let remote = false;
      if (login.step === 'ready') {
        const finished = new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), 30000);
          loginListeners.push(next => { if (next.step === 'closed') { clearTimeout(timer); resolve(true); } });
        });
        try { await client.invoke({ _: 'logOut' }); remote = await finished; } catch { remote = false; }
      }
      await account.close();
      rmSync(root, { recursive: true, force: true });
      await keychain.remove(keyName);
      return { remote };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const resolve of sending.values()) resolve({ _: 'closed' });
      // TDLib closes its database; a client whose session already ended has nothing to close.
      await Promise.race([client.close().catch(() => undefined), new Promise(resolve => { setTimeout(resolve, 10_000).unref(); })]);
    },
  };
  return account;
}
