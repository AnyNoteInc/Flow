import {
  channelReply, channelRequest, type ChannelConnection, type ChannelFailure, type ChannelPage, type ChannelReply,
  type CommDispatch, type CommOutcome, type ServiceCheck,
} from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure } from './company-api.js';
import { checkExchange, exchangeMailbox, exchangeReply, ewsTransport, type EwsFetch } from './company-ews.js';
import type { WorkerPort } from './company-worker.js';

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
}

export function channelFailureOf(error: unknown): { reason: ChannelFailure; retryAfterSeconds?: number } {
  if (error instanceof RetryLater) return { reason: 'unreachable', retryAfterSeconds: Math.min(86_400, Math.max(1, Math.ceil(error.seconds))) };
  if (!(error instanceof ApiFailure)) return { reason: 'incompatible' };
  switch (error.kind) {
    case 'address': case 'certificate': case 'credentials': case 'permissions': case 'unreachable': return { reason: error.kind };
    case 'unavailable': return { reason: 'unreachable' };
    default: return { reason: 'incompatible' };
  }
}

function open(connection: ChannelConnection, options: Options): Channel {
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
  let channel: Channel | undefined;
  // One request at a time: a check or a page never runs between the draft and the sending of a reply.
  let queue: Promise<unknown> = Promise.resolve();
  const answer = (reply: ChannelReply) => port.postMessage(channelReply.parse(reply));
  port.on('message', ({ data }) => {
    const parsed = channelRequest.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === 'channel.config') { channel ??= open(message.connection, options); return; }
    const { id } = message;
    const current = channel;
    if (!current) return answer({ type: 'channel.failed', id, reason: 'address' });
    queue = queue.then(async () => {
      try {
        switch (message.type) {
          case 'channel.read': return answer({ type: 'channel.page', id, page: await current.read(message.after) });
          case 'channel.check': return answer({ type: 'channel.checked', id, check: await current.check() });
          case 'channel.send': return answer({ type: 'channel.sent', id, outcome: await current.send(message.job, message.deliver) });
        }
      } catch (error) { answer({ type: 'channel.failed', id, ...channelFailureOf(error) }); }
    });
  });
}
