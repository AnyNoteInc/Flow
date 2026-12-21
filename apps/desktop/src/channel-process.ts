import { randomUUID } from 'node:crypto';
import { exchangeLogin, type LoginChallenge } from '@flow/integrations';
import {
  channelConnection, channelReply, channelRequest, serviceCheck, type ChannelConnection, type ChannelFailure, type ChannelPage,
  type ChannelReply, type ChannelRequest, type CommDispatch, type CommOutcome, type ServiceCheck, type ServiceConnection,
} from '@flow/shared';
import type { Vault } from './secrets';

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
export function channelProcess({ fork, timeoutMs = 120_000, sendTimeoutMs = 300_000 }: {
  fork: () => ChannelChild; timeoutMs?: number; sendTimeoutMs?: number;
}) {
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
      throw reply?.type === 'channel.failed' ? new ChannelError(reply.reason, reply.retryAfterSeconds) : new ChannelError();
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
    pid: () => child?.pid,
    /** The connection the running process was started for. */
    connection: () => child ? channelConnection.parse(JSON.parse(document)) : undefined,
    stop,
    close() { closed = true; stop(); },
  };
}
export type ChannelProcess = ReturnType<typeof channelProcess>;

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
    const password = await vault.resolve(answer.password, new Set([answer.password.slice(9, -1)])).catch(() => undefined);
    return typeof password === 'string' && password ? { user: answer.user, password } : undefined;
  };
}

/** Chromium sends a Kerberos ticket only to this server, and only when the connection signs in with it. */
export function negotiateServers(connections: readonly ServiceConnection[]) {
  return connections.flatMap(item => item.kind === 'exchange' && item.auth.scheme === 'negotiate' ? [new URL(item.ews).hostname] : []).join(',');
}
