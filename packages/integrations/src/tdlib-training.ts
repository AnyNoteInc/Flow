import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TdClient, TdFactory, TdObject, TdOptions } from './telegram-account.js';

// The training TDLib server (S6-11). It speaks the part of the TDLib 1.8.72 JSON interface that
// «Поток» uses, with the field names and error codes of the real library, and never touches the
// network. An account here is fictional: the phone is a Telegram test number (99966XYYYY), the
// code and the password are fixed below. Like TDLib it keeps its session in the database folder
// it was given, sealed with the database key, and nowhere else.
export const training = {
  phone: '+9996612345', code: '22222', password: 'учебный пароль', hint: 'как в учебнике',
  me: { id: 5100, first_name: 'Анна', last_name: 'Учебная' },
};
type Message = TdObject & { id: number; chat_id: number; date: number; is_outgoing: boolean };
const users = new Map<number, TdObject>([
  [5100, { _: 'user', id: 5100, first_name: 'Анна', last_name: 'Учебная', type: { _: 'userTypeRegular' } }],
  [5101, { _: 'user', id: 5101, first_name: 'Мария', last_name: '', type: { _: 'userTypeRegular' } }],
  [5102, { _: 'user', id: 5102, first_name: 'Денис', last_name: 'К.', type: { _: 'userTypeRegular' } }],
  [5199, { _: 'user', id: 5199, first_name: 'Погода', last_name: '', type: { _: 'userTypeBot', can_join_groups: false } }],
]);
const chats = new Map<number, TdObject>([
  [5101, { _: 'chat', id: 5101, title: 'Мария', type: { _: 'chatTypePrivate', user_id: 5101 } }],
  [-1002001, { _: 'chat', id: -1002001, title: 'Релиз 2.4', type: { _: 'chatTypeSupergroup', supergroup_id: 2001, is_channel: false } }],
  [-1002002, { _: 'chat', id: -1002002, title: 'Новости компании', type: { _: 'chatTypeSupergroup', supergroup_id: 2002, is_channel: true } }],
  [5199, { _: 'chat', id: 5199, title: 'Погода', type: { _: 'chatTypePrivate', user_id: 5199 } }],
  [5100, { _: 'chat', id: 5100, title: 'Избранное', type: { _: 'chatTypePrivate', user_id: 5100 } }],
  [-3003, { _: 'chat', id: -3003, title: 'Секретный', type: { _: 'chatTypeSecret', secret_chat_id: 3003, user_id: 5102 } }],
]);
const error = (code: number, message: string) => Object.assign(new Error(message), { _: 'error', code, message });
const text = (value: string) => ({ _: 'messageText', text: { _: 'formattedText', text: value, entities: [] } });
export const trainingStart = 1_797_750_000; // 2026-12-18, seconds

/** One fictional Telegram server shared by the clients a test opens, so a restart finds the session. */
export function trainingTdlib() {
  const history = new Map<number, Message[]>([...chats.keys()].map(id => [id, []]));
  let serverId = 1;
  let clock = trainingStart;
  let wrongCodes = 0;
  const opened: TdOptions[] = [];
  /** Requests by name, to see what a pass really asked for. */
  const asked: string[] = [];
  const clients = new Set<{ emit: (update: TdObject) => void }>();
  /** Hold back the result of sendMessage as if the network dropped after the request left. */
  let dropNextSend = false;
  let offline = false;

  function post(chat: number, sender: number, body: string | TdObject, outgoing = false, reply?: number): Message {
    const message: Message = {
      _: 'message', id: (serverId++) * 1048576, chat_id: chat, date: ++clock, is_outgoing: outgoing,
      sender_id: { _: 'messageSenderUser', user_id: sender },
      content: typeof body === 'string' ? text(body) : body,
      ...(reply ? { reply_to: { _: 'messageReplyToMessage', chat_id: chat, message_id: reply } } : {}),
    };
    history.get(chat)!.push(message);
    for (const client of clients) client.emit({ _: 'updateNewMessage', message: structuredClone(message) });
    return message;
  }

  const factory: TdFactory = options => {
    opened.push(structuredClone(options));
    const listeners: Array<(update: TdObject) => void> = [];
    const binlog = join(options.databaseDirectory, 'td.binlog');
    const seal = createHash('sha256').update('training\n' + options.databaseEncryptionKey).digest('hex');
    let state: TdObject = { _: 'authorizationStateWaitTdlibParameters' };
    let closed = false;
    const self = { emit(update: TdObject) { if (!closed) for (const listener of listeners) queueMicrotask(() => listener(update)); } };
    clients.add(self);
    function become(next: TdObject) {
      state = next;
      self.emit({ _: 'updateAuthorizationState', authorization_state: next });
    }
    // Like tdl: the parameters are sent on the first state, then TDLib opens its database.
    queueMicrotask(() => {
      mkdirSync(options.databaseDirectory, { recursive: true, mode: 0o700 });
      mkdirSync(options.filesDirectory, { recursive: true, mode: 0o700 });
      if (existsSync(binlog) && readFileSync(binlog, 'utf8') !== seal) {
        self.emit({ _: 'error', code: 401, message: 'Wrong database encryption key' });
        return;
      }
      become(existsSync(binlog) ? { _: 'authorizationStateReady' } : { _: 'authorizationStateWaitPhoneNumber' });
    });
    const need = (expected: string) => { if (state._ !== expected) throw error(400, 'Unexpected request'); };
    const client: TdClient = {
      on(event, listener) { if (event === 'update') listeners.push(listener as (update: TdObject) => void); },
      async invoke(request) {
        if (closed) throw error(500, 'Request aborted');
        asked.push(request._);
        // Like TDLib without a network: a request for history waits for it.
        if (offline && request._ === 'getChatHistory') return new Promise(() => undefined);
        switch (request._) {
          case 'setAuthenticationPhoneNumber':
            need('authorizationStateWaitPhoneNumber');
            if (request.phone_number !== training.phone) throw error(400, 'PHONE_NUMBER_INVALID');
            become({ _: 'authorizationStateWaitCode', code_info: { _: 'authenticationCodeInfo', phone_number: training.phone,
              type: { _: 'authenticationCodeTypeTelegramMessage', length: 5 }, timeout: 0 } });
            return { _: 'ok' };
          case 'checkAuthenticationCode':
            need('authorizationStateWaitCode');
            if (wrongCodes >= 3) throw error(429, 'Too Many Requests: retry after 30');
            if (request.code !== training.code) { wrongCodes++; throw error(400, 'PHONE_CODE_INVALID'); }
            become({ _: 'authorizationStateWaitPassword', password_hint: training.hint, has_recovery_email_address: false,
              has_passport_data: false, recovery_email_address_pattern: '' });
            return { _: 'ok' };
          case 'checkAuthenticationPassword':
            need('authorizationStateWaitPassword');
            if (request.password !== training.password) throw error(400, 'PASSWORD_HASH_INVALID');
            writeFileSync(binlog, seal, { mode: 0o600 });
            become({ _: 'authorizationStateReady' });
            return { _: 'ok' };
          case 'getMe': need('authorizationStateReady'); return structuredClone(users.get(training.me.id)!);
          case 'getUser': {
            const user = users.get(Number(request.user_id));
            if (!user) throw error(404, 'User not found');
            return structuredClone(user);
          }
          case 'loadChats': need('authorizationStateReady'); throw error(404, 'Not Found');
          case 'getChats': need('authorizationStateReady');
            return { _: 'chats', total_count: chats.size, chat_ids: [...chats.keys()].slice(0, Number(request.limit)) };
          case 'getChat': {
            const chat = chats.get(Number(request.chat_id));
            if (!chat) throw error(400, 'Chat not found');
            return structuredClone({ ...chat, last_message: history.get(Number(request.chat_id))!.at(-1) ?? null });
          }
          case 'getChatHistory': {
            need('authorizationStateReady');
            const list = history.get(Number(request.chat_id));
            if (!list) throw error(400, 'Chat not found');
            const limit = Number(request.limit), from = Number(request.from_message_id);
            if (!Number.isInteger(limit) || limit < 1 || limit > 100 || Number(request.offset) !== 0) throw error(400, 'Invalid limit');
            // Newest first, starting at from_message_id inclusive; like TDLib, a page may be short.
            const older = [...list].reverse().filter(message => !from || message.id <= from);
            return { _: 'messages', total_count: older.length, messages: structuredClone(older.slice(0, Math.min(limit, 20))) };
          }
          case 'sendMessage': {
            need('authorizationStateReady');
            const chat = Number(request.chat_id);
            if (!history.has(chat)) throw error(400, 'Chat not found');
            const content = request.input_message_content as { _: string; text?: { text?: string } };
            const reply = request.reply_to as { _: string; message_id?: number } | undefined;
            if (content?._ !== 'inputMessageText' || !content.text?.text) throw error(400, 'Message text is empty');
            const temporary = { _: 'message', id: 1, chat_id: chat, date: clock, is_outgoing: true,
              sending_state: { _: 'messageSendingStatePending' }, content: text(content.text.text) };
            const drop = dropNextSend;
            dropNextSend = false;
            setTimeout(() => {
              const sent = post(chat, training.me.id, content.text!.text!, true, reply?.message_id);
              if (!drop) self.emit({ _: 'updateMessageSendSucceeded', old_message_id: 1, message: structuredClone(sent) });
            }, 5);
            return temporary;
          }
          case 'logOut':
            need('authorizationStateReady');
            become({ _: 'authorizationStateLoggingOut' });
            setTimeout(() => become({ _: 'authorizationStateClosed' }), 5);
            return { _: 'ok' };
          default: throw error(400, 'Unsupported request ' + request._);
        }
      },
      async close() { closed = true; clients.delete(self); listeners.length = 0; },
    };
    return client;
  };
  return {
    factory, opened, asked,
    /** Someone writes in a chat. */
    write: (chat: number, sender: number, body: string | TdObject) => post(chat, sender, body),
    edit(chat: number, id: number, value: string) {
      const message = history.get(chat)!.find(item => item.id === id)!;
      message.content = text(value);
      for (const client of clients) client.emit({ _: 'updateMessageContent', chat_id: chat, message_id: id, new_content: text(value) });
    },
    remove(chat: number, id: number) {
      history.set(chat, history.get(chat)!.filter(item => item.id !== id));
      for (const client of clients) client.emit({ _: 'updateDeleteMessages', chat_id: chat, message_ids: [id], is_permanent: true, from_cache: false });
    },
    sent: (chat: number) => history.get(chat)!.filter(message => message.is_outgoing),
    dropNextSend() { dropNextSend = true; },
    /** The network comes and goes; TDLib tells its clients. */
    network(online: boolean) {
      offline = !online;
      for (const client of clients) client.emit({ _: 'updateConnectionState', state: { _: online ? 'connectionStateReady' : 'connectionStateWaitingForNetwork' } });
    },
    /** The person answers from the Telegram app on another device. */
    reply: (chat: number, body: string, to?: number) => post(chat, training.me.id, body, true, to),
  };
}
export type TrainingTdlib = ReturnType<typeof trainingTdlib>;
