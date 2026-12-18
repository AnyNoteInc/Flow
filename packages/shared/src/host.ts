import { z } from 'zod';

// Private messages over Electron's utilityProcess port. Never exposed by preload.
const id = z.string().min(1).max(256);
const method = z.enum(['chatgpt', 'apiKey']);
export const hostRequest = z.discriminatedUnion('method', [
  z.strictObject({ id, method: z.literal('status') }),
  z.strictObject({ id, method: z.literal('login'), auth: method, apiKey: z.string().min(1).optional() }),
  z.strictObject({ id, method: z.literal('logout') }),
  z.strictObject({ id, method: z.literal('send'), threadId: id, text: z.string().min(1).max(16_000) }),
  z.strictObject({ id, method: z.literal('cancel'), threadId: id }),
  z.strictObject({ id, method: z.literal('shutdown') }),
]);

export const hostMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('account'), id: id.optional(), method: method.nullable(), pending: z.boolean(), reset: z.boolean().optional() }),
  z.strictObject({ type: z.literal('loginUrl'), id, url: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ type: z.literal('answer'), id, text: z.string().min(1).max(256_000) }),
  z.strictObject({ type: z.literal('ok'), id }),
  z.strictObject({ type: z.literal('fault'), id: id.optional(),
    code: z.enum(['offline', 'failed', 'unauthorized', 'busy', 'interrupted', 'timeout']) }),
  z.strictObject({ type: z.literal('restarted') }),
]);
export type HostMessage = z.infer<typeof hostMessage>;
export type HostRequest = z.infer<typeof hostRequest>;

export const smokePrompt = 'Ответь одним словом «Готово». Не используй инструменты.';
