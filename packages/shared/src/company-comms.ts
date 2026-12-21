import { z } from 'zod';
import { channelFailure, commDispatch, commPause, commPost, commReceipt } from './comms.ts';
import { exchangeConnection, serviceCheck } from './services.ts';

// S6-17.5: the process of one mail or messenger connection outside the test profile. The core sends
// it the connection's document without secrets, asks for pages after a position and hands over
// replies the person approved. The position is opaque to the core: it is stored with the posts.
export const channelConnection = z.discriminatedUnion('kind', [exchangeConnection]);
export const channelPosition = z.string().min(1).max(40_000);
export const channelOutcome = z.union([z.enum(['unknown', 'failed']), commPause, commReceipt]);
const call = { id: z.uuid() };
export const channelRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('channel.config'), connection: channelConnection }),
  z.strictObject({ type: z.literal('channel.read'), ...call, after: channelPosition.nullable() }),
  z.strictObject({ type: z.literal('channel.send'), ...call, job: commDispatch, deliver: z.boolean() }),
  z.strictObject({ type: z.literal('channel.check'), ...call }),
]);
export const channelPage = z.strictObject({ next: channelPosition, more: z.boolean(), posts: z.array(commPost).max(1000) });
export const channelReply = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('channel.page'), ...call, page: channelPage }),
  z.strictObject({ type: z.literal('channel.sent'), ...call, outcome: channelOutcome }),
  z.strictObject({ type: z.literal('channel.checked'), ...call, check: serviceCheck }),
  z.strictObject({ type: z.literal('channel.failed'), ...call, reason: channelFailure,
    retryAfterSeconds: z.int().min(1).max(86_400).optional() }),
]);
export type ChannelConnection = z.infer<typeof channelConnection>;
export type ChannelRequest = z.infer<typeof channelRequest>;
export type ChannelReply = z.infer<typeof channelReply>;
export type ChannelPage = z.infer<typeof channelPage>;
