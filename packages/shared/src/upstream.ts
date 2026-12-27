import { z } from 'zod';
import { serverReason } from './trust.ts';
import { digest } from './workflows.ts';

// Private main ↔ gateway channel. No part is accepted from preload or Codex.
/** What a connection is made to. The only frame that carries keys, and they stay in the memory of the gateway. */
export const peerTarget = z.discriminatedUnion('transport', [
  z.strictObject({ transport: z.literal('stdio'), command: z.string().min(1).max(4096), args: z.array(z.string().max(4096)).max(64),
    cwd: z.string().min(1).max(4096), env: z.record(z.string().min(1).max(128), z.string().max(65_536)) }),
  z.strictObject({ transport: z.literal('http'), url: z.string().min(1).max(2048), headers: z.record(z.string().min(1).max(64), z.string().max(20_000)),
    /** The record of a sign-in through the browser. The gateway writes and reads it, the core only keeps it. */
    session: z.string().max(131_072).optional() }),
]);
const timeout = z.int().min(100).max(600_000);
export const upstreamRequest = z.discriminatedUnion('kind', [
  /** Connects, unless it is connected, and reads the tools. */
  z.strictObject({ kind: z.literal('open'), connection: digest, target: peerTarget, timeout }),
  z.strictObject({ kind: z.literal('list'), connection: digest, timeout }),
  z.strictObject({ kind: z.literal('call'), connection: digest, timeout,
    name: z.string().min(1).max(128), arguments: z.record(z.string(), z.unknown()) }),
  z.strictObject({ kind: z.literal('signIn'), connection: digest, timeout, url: z.string().min(1).max(2048), scope: z.string().max(4096).optional() }),
]);
export const upstreamFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('upstream'), id: z.uuid(), request: upstreamRequest }),
  z.strictObject({ type: z.literal('abort'), id: z.uuid() }),
  z.strictObject({ type: z.literal('confirmed'), id: z.uuid() }),
  z.strictObject({ type: z.literal('release'), connection: digest }),
]);
export const upstreamAnswer = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('tools'), tools: z.array(z.unknown()).max(1024) }),
  z.strictObject({ type: z.literal('result'), data: z.record(z.string(), z.unknown()) }),
  z.strictObject({ type: z.literal('signedIn'), session: z.string().min(1).max(131_072) }),
  /** There is no such connection any more: open it again. A call was not made. */
  z.strictObject({ type: z.literal('cold') }),
  z.strictObject({ type: z.literal('failed'), reason: serverReason, detail: z.string().max(2000).optional(),
    /** The call may have reached the server: its result is unknown. */
    dispatched: z.literal(true).optional() }),
]);
export const upstreamReply = z.strictObject({ type: z.literal('upstream'), id: z.uuid(), answer: upstreamAnswer });
export const upstreamEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('confirm'), id: z.uuid() }),
  /** The page of a sign-in: the core checks it and opens it in the system browser. */
  z.strictObject({ type: z.literal('browser'), id: z.uuid(), url: z.string().min(1).max(8192) }),
  /** The provider replaced the token: the old one no longer works. */
  z.strictObject({ type: z.literal('session'), connection: digest, session: z.string().min(1).max(131_072) }),
  z.strictObject({ type: z.literal('changed'), connection: digest }),
]);
export type PeerTarget = z.infer<typeof peerTarget>;
export type UpstreamRequest = z.infer<typeof upstreamRequest>;
export type UpstreamAnswer = z.infer<typeof upstreamAnswer>;
export type UpstreamEvent = z.infer<typeof upstreamEvent>;
