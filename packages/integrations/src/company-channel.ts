import { randomUUID } from 'node:crypto';
import {
  channelEvent, channelReply, channelRequest, type ChannelConnection, type ChannelEvent, type ChannelFailure, type ChannelPage, type ChannelReply,
  type CommDispatch, type CommOutcome, type ServiceCheck,
} from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure } from './company-api.js';
import { checkExchange, exchangeMailbox, exchangeReply, ewsTransport, type EwsFetch } from './company-ews.js';
import type { WorkerPort } from './company-worker.js';
import type { Keychain, TdFactory } from './telegram-account.js';
import { ChannelStop, telegramChannel, type TelegramChannel } from './telegram-channel.js';

// S6-17.5: the process of one mail or messenger connection. It reads pages after the position the
// core gives it, and sends only what the core hands over after an approval in the Inbox.
export interface Channel {
  read(after: string | null): Promise<ChannelPage>;
  send(job: CommDispatch, deliver: boolean): Promise<CommOutcome>;
  check(): Promise<ServiceCheck>;
}
interface Options {
  /** Chromium's fetch of the utility process: it signs in to Exchange (S6-10). */
  fetch: EwsFetch;
  /** The test profile reaches loopback servers only, whatever a connection names. */
  loopback?: boolean;
  /** Telegram (S6-17.5b): the folder of «Поток», and TDLib loaded on the first use. */
  telegram?: { home: string; factory: () => TdFactory; version: string; waitMs?: number; answerTimeoutMs?: number; pageLimit?: number };
}

export function channelFailureOf(error: unknown): { reason: ChannelFailure; retryAfterSeconds?: number } {
  if (error instanceof ChannelStop) return { reason: error.reason,
    ...(error.retryAfterSeconds && { retryAfterSeconds: Math.min(86_400, Math.max(1, Math.ceil(error.retryAfterSeconds))) }) };
  if (error instanceof RetryLater) return { reason: 'unreachable', retryAfterSeconds: Math.min(86_400, Math.max(1, Math.ceil(error.seconds))) };
  if (!(error instanceof ApiFailure)) return { reason: 'incompatible' };
  switch (error.kind) {
    case 'address': case 'certificate': case 'credentials': case 'permissions': case 'unreachable': return { reason: error.kind };
    case 'unavailable': return { reason: 'unreachable' };
    default: return { reason: 'incompatible' };
  }
}

function openMail(connection: Extract<ChannelConnection, { kind: 'exchange' }>, options: Options): Channel {
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(connection.ews).hostname);
  const transport = ewsTransport(connection, options.loopback && !local ? async () => { throw new TypeError('outside loopback'); } : options.fetch);
  const mailbox = exchangeMailbox(connection, transport);
  return {
    async read(after) {
      const { next, more, posts } = await mailbox.read(after);
      return { next, more, posts };
    },
    send: (job, deliver) => exchangeReply(connection, transport, job, deliver),
    check: () => checkExchange(connection, transport),
  };
}

export function channelWorker(port: WorkerPort, options: Options) {
  let channel: Channel | TelegramChannel | undefined;
  // One request at a time: a check or a page never runs between the draft and the sending of a reply.
  let queue: Promise<unknown> = Promise.resolve();
  const answer = (reply: ChannelReply) => port.postMessage(channelReply.parse(reply));
  const tell = (event: ChannelEvent) => port.postMessage(channelEvent.parse(event));
  // The keychain belongs to the core: this process asks it for the two secrets of its connection.
  const asked = new Map<string, (reply: { ok: boolean; value?: string }) => void>();
  function secret(action: 'read' | 'write' | 'remove', name: string, value?: string) {
    return new Promise<string | undefined>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => { asked.delete(id); reject(new Error('The keychain did not answer')); }, 60_000);
      asked.set(id, reply => {
        clearTimeout(timer);
        asked.delete(id);
        if (reply.ok) resolve(reply.value); else reject(new Error('The keychain refused'));
      });
      tell({ type: 'channel.secret', id, action, name, ...(value !== undefined && { value }) });
    });
  }
  const keychain: Keychain = {
    read: name => secret('read', name),
    write: async (name, value) => { await secret('write', name, value); },
    remove: async name => { await secret('remove', name); },
  };
  function open(connection: ChannelConnection) {
    if (connection.kind === 'exchange') return openMail(connection, options);
    if (!options.telegram) return undefined;
    return telegramChannel(connection, { ...options.telegram, keychain,
      changed: () => tell({ type: 'channel.changed' }), revised: post => tell({ type: 'channel.revised', post }) });
  }
  port.on('message', ({ data }) => {
    const parsed = channelRequest.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === 'channel.config') { channel ??= open(message.connection); return; }
    if (message.type === 'channel.secret') { asked.get(message.id)?.(message); return; }
    const { id } = message;
    const current = channel;
    if (!current) return answer({ type: 'channel.failed', id, reason: 'incompatible' });
    queue = queue.then(async () => {
      try {
        switch (message.type) {
          case 'channel.read': return answer({ type: 'channel.page', id, page: await current.read(message.after) });
          case 'channel.check': return answer({ type: 'channel.checked', id, check: await current.check() });
          case 'channel.login': case 'channel.chats': case 'channel.leave': {
            if (!('login' in current)) return answer({ type: 'channel.failed', id, reason: 'incompatible' });
            if (message.type === 'channel.login') return answer({ type: 'channel.login', id, login: await current.login(message.answer) });
            if (message.type === 'channel.chats') return answer({ type: 'channel.chats', id, chats: await current.chats() });
            return answer({ type: 'channel.left', id, ...await current.leave() });
          }
          case 'channel.send': return answer({ type: 'channel.sent', id, outcome: await current.send(message.job, message.deliver) });
        }
      } catch (error) { answer({ type: 'channel.failed', id, ...channelFailureOf(error) }); }
    });
  });
}
