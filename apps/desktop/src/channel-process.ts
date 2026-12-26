import { randomUUID } from 'node:crypto';
import { databaseKeyName, exchangeLogin, type LoginChallenge } from '@flow/integrations';
import {
  channelConnection, channelEvent, channelReply, channelRequest, connectionSecretRefs, serviceCheck, type ChannelConnection, type ChannelEvent,
  type ChannelFailure, type ChannelPage, type ChannelReply, type ChannelRequest, type CommDispatch, type CommOutcome, type CommPost, type ServiceCheck,
  type ServiceConnection, type TelegramAnswer, type TelegramChat, type TelegramConnection, type TelegramLogin,
} from '@flow/shared';
import { secretFor } from './company-connections';
import { SecretError, type Vault } from './secrets';

export interface ChannelChild {
  pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', receive: (message: unknown) => void): void;
  once(event: 'exit', done: () => void): void;
  kill(): void;
}
export class ChannelError extends Error {
  constructor(readonly reason?: ChannelFailure, readonly retryAfterSeconds?: number) { super(reason ?? 'offline'); }
}
type Draft<T> = T extends { id: string } ? Omit<T, 'id'> : never;

/**
 * The core side of the process of one mail or messenger connection (S6-17.5). It starts with the
 * first request, and again when the connection's document changes. A reply whose answer was lost is
 * «unknown»: the caller looks for it instead of sending it again.
 */
export function channelProcess({ fork, timeoutMs = 120_000, sendTimeoutMs = 300_000, secrets }: {
  fork: () => ChannelChild; timeoutMs?: number; sendTimeoutMs?: number;
  /** Answers the process's request for a secret of its own connection. */
  secrets?: ReturnType<typeof telegramSecrets>;
}) {
  type Listener = { changed(connection: ChannelConnection): void; revised(connection: ChannelConnection, post: CommPost): void };
  const listeners: Listener[] = [];
  let child: ChannelChild | undefined;
  let document = '';
  let closed = false;
  const pending = new Map<string, (reply?: ChannelReply) => void>();
  function stop() {
    const previous = child;
    child = undefined;
    for (const accept of [...pending.values()]) accept();
    previous?.kill();
  }
  function start(connection: ChannelConnection) {
    const next = JSON.stringify(connection);
    if (child && document === next) return child;
    stop();
    const started = fork();
    started.on('message', raw => {
      if (child !== started || closed) return;
      const event = channelEvent.safeParse(raw);
      if (event.success) return heard(started, connection, event.data);
      const reply = channelReply.safeParse(raw);
      const accept = reply.success ? pending.get(reply.data.id) : undefined;
      if (accept) accept(reply.data); else stop();
    });
    started.once('exit', () => { if (child === started) stop(); });
    child = started;
    document = next;
    started.postMessage(channelRequest.parse({ type: 'channel.config', connection }));
    return started;
  }
  function heard(from: ChannelChild, connection: ChannelConnection, event: ChannelEvent) {
    if (event.type === 'channel.changed') { for (const listener of listeners) listener.changed(connection); return; }
    if (event.type === 'channel.revised') { for (const listener of listeners) listener.revised(connection, event.post); return; }
    const { id } = event;
    void (secrets?.(connection, event) ?? Promise.reject(new Error('No keychain'))).then(
      value => ({ type: 'channel.secret', id, ok: true, ...(value !== undefined && { value }) }), () => ({ type: 'channel.secret', id, ok: false }))
      .then(answer => { if (child === from) from.postMessage(channelRequest.parse(answer)); }).catch(() => { if (child === from) stop(); });
  }
  function ask(connection: ChannelConnection, body: Draft<ChannelRequest>, limit = timeoutMs) {
    if (closed) return Promise.resolve(undefined);
    const message = channelRequest.parse({ ...body, id: randomUUID() }) as ChannelRequest & { id: string };
    const target = start(channelConnection.parse(connection));
    return new Promise<ChannelReply | undefined>(resolve => {
      // The process has its own time limits: silence means it hung.
      const timer = setTimeout(stop, limit);
      pending.set(message.id, reply => {
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(reply);
      });
      try { target.postMessage(message); } catch { stop(); }
    });
  }
  return {
    async read(connection: ChannelConnection, after: string | null): Promise<ChannelPage> {
      const reply = await ask(connection, { type: 'channel.read', after });
      if (reply?.type === 'channel.page') return reply.page;
      throw refusal(reply);
    },
    async send(connection: ChannelConnection, job: CommDispatch, deliver: boolean): Promise<CommOutcome> {
      const reply = await ask(connection, { type: 'channel.send', job, deliver }, sendTimeoutMs);
      return reply?.type === 'channel.sent' ? reply.outcome : 'unknown';
    },
    async check(connection: ChannelConnection): Promise<ServiceCheck> {
      const reply = await ask(connection, { type: 'channel.check' });
      return reply?.type === 'channel.checked' && reply.check.name === connection.name ? reply.check :
        serviceCheck.parse({ name: connection.name, result: 'unreachable', checkedAt: new Date().toISOString() });
    },
    /** Telegram's sign-in: the current step, or the next one after an answer. */
    async login(connection: TelegramConnection, answer?: TelegramAnswer): Promise<TelegramLogin> {
      const reply = await ask(connection, { type: 'channel.login', ...(answer && { answer }) });
      if (reply?.type === 'channel.login') return reply.login;
      throw refusal(reply);
    },
    async chats(connection: TelegramConnection): Promise<TelegramChat[]> {
      const reply = await ask(connection, { type: 'channel.chats' });
      if (reply?.type === 'channel.chats') return reply.chats;
      throw refusal(reply);
    },
    async leave(connection: TelegramConnection): Promise<{ remote: boolean }> {
      const reply = await ask(connection, { type: 'channel.leave' });
      if (reply?.type === 'channel.left') return { remote: reply.remote };
      throw refusal(reply);
    },
    /** What the process says between requests: new messages, edits and deletions. */
    listen(listener: Listener) { listeners.push(listener); },
    pid: () => child?.pid,
    /** The connection the running process was started for. */
    connection: () => child ? channelConnection.parse(JSON.parse(document)) : undefined,
    stop,
    close() { closed = true; stop(); },
  };
}
export type ChannelProcess = ReturnType<typeof channelProcess>;
const refusal = (reply?: ChannelReply) => reply?.type === 'channel.failed' ? new ChannelError(reply.reason, reply.retryAfterSeconds) : new ChannelError();

/**
 * S6-17.5b: the two secrets the Telegram process may ask for: the api_hash of its connection, to
 * read, and the key of its session database, which it makes itself. Any other name is refused.
 */
export function telegramSecrets(vault: Pick<Vault, 'put' | 'remove' | 'resolve'>) {
  return async (connection: ChannelConnection, { action, name, value }: Extract<ChannelEvent, { type: 'channel.secret' }>) => {
    if (connection.kind !== 'telegram') throw new Error('Unexpected secret');
    const key = name === databaseKeyName(connection.name);
    if (!key && (action !== 'read' || '${secret:' + name + '}' !== connectionSecretRefs(connection).apiHash)) throw new Error('Unexpected secret');
    if (action === 'write') { await vault.put(name, value!); return; }
    if (action === 'remove') { await vault.remove(name); return; }
    try {
      const found = await secretFor(connection, () => vault.resolve('${secret:' + name + '}', new Set([name])));
      if (typeof found !== 'string') throw new Error('Unexpected secret');
      return found;
    } catch (error) {
      // Only «there is none» may start a new session: a locked keychain must not cost the person the old one.
      if (error instanceof SecretError && error.message === 'missing') return undefined;
      throw error;
    }
  };
}

/** Who asks for a password: Electron's `app#login` for a request of a utility process. */
export interface LoginRequest { url: string; pid: number; firstAuthAttempt: boolean }
/**
 * S6-17.5: the core answers a sign-in request of the mail process only, for the address of its own
 * connection, and once per request. A refused password is not repeated, so Exchange does not lock
 * the account out.
 */
export function exchangeSignIn({ channel, vault }: { channel: Pick<ChannelProcess, 'pid' | 'connection'>; vault: Pick<Vault, 'resolve'> }) {
  return async (contents: unknown, request: LoginRequest, challenge: Omit<LoginChallenge, 'url'>) => {
    const connection = channel.connection();
    if (contents || !connection || connection.kind !== 'exchange' || request.pid !== channel.pid() || !request.firstAuthAttempt) return;
    const answer = exchangeLogin(connection, { ...challenge, url: request.url });
    if (!answer) return;
    const password = await secretFor(connection, () => vault.resolve(answer.password, new Set([answer.password.slice(9, -1)]))).catch(() => undefined);
    return typeof password === 'string' && password ? { user: answer.user, password } : undefined;
  };
}

/** Chromium sends a Kerberos ticket only to this server, and only when the connection signs in with it. */
export function negotiateServers(connections: readonly ServiceConnection[]) {
  return connections.flatMap(item => item.kind === 'exchange' && item.auth.scheme === 'negotiate' ? [new URL(item.ews).hostname] : []).join(',');
}
/**
 * What Chromium's NTLM/Negotiate allowlist gets. An empty list is no list to it: on Windows it then sends the person's
 * domain credentials to every host of the Local intranet zone. A name that never resolves stands for none.
 */
export const ticketAllowlist = (servers: string) => servers || 'flow.invalid';
