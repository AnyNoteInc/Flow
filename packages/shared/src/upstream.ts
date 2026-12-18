import { z } from 'zod';
import { remoteToolName } from './tools.ts';
import { serverSnapshot } from './trust.ts';

// Private main ↔ gateway channel. No part is accepted from preload or Codex.
export const upstreamAction = z.strictObject({ name: remoteToolName, arguments: z.record(z.string(), z.unknown()) });
export const upstreamRequest = z.strictObject({
  server: serverSnapshot,
  allow: z.array(remoteToolName).max(24),
  action: upstreamAction.optional(),
  credential: z.string().min(1).max(8192).regex(/^[^\0\r\n]+$/).optional(),
});
export const upstreamFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('upstream'), id: z.uuid(), request: upstreamRequest }),
  z.strictObject({ type: z.literal('abort'), id: z.uuid() }),
  z.strictObject({ type: z.literal('confirmed'), id: z.uuid() }),
]);
export const upstreamAnswer = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('inventory'), names: z.array(remoteToolName).min(1).max(24) }),
  z.strictObject({ type: z.literal('result'), data: z.record(z.string(), z.unknown()) }),
  z.strictObject({ type: z.literal('unavailable') }),
]);
export const upstreamCheck = z.strictObject({ type: z.literal('confirm'), id: z.uuid() });
export const upstreamReply = z.strictObject({ type: z.literal('upstream'), id: z.uuid(), answer: upstreamAnswer });
export type UpstreamAction = z.infer<typeof upstreamAction>;
export type UpstreamRequest = z.infer<typeof upstreamRequest>;
export type UpstreamAnswer = z.infer<typeof upstreamAnswer>;
