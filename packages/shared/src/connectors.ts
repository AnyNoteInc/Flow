import { z } from 'zod';

// Projected subset of a Sentry issue response. Extra upstream fields never cross the utility process boundary.
export const sentryIssue = z.object({
  id: z.string().regex(/^[1-9][0-9]{0,15}$/),
  shortId: z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,12}$/),
  project: z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }),
  level: z.enum(['debug', 'info', 'warning', 'error', 'fatal']),
  status: z.enum(['unresolved', 'resolved', 'ignored']),
  title: z.string().trim().min(1).max(320),
  firstSeen: z.iso.datetime({ offset: true }),
  lastSeen: z.iso.datetime({ offset: true }),
  fingerprint: z.array(z.string().min(1).max(160)).max(8).optional(),
});
export const sentryCursor = z.string().regex(/^sample:[1-9]\d{2,9}$/);
export const sentryPage = z.strictObject({
  issues: z.array(sentryIssue).max(100), next: sentryCursor, more: z.boolean(),
});
export const connectorRequest = z.strictObject({
  type: z.literal('readSentry'), id: z.uuid(), after: sentryCursor.nullable(), inject: z.boolean(),
});
export const connectorResponse = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('sentryPage'), id: z.uuid(), page: sentryPage }),
  z.strictObject({ type: z.literal('error'), id: z.uuid() }),
]);
export type ConnectorRequest = z.infer<typeof connectorRequest>;
export type SentryIssue = z.infer<typeof sentryIssue>;
export type SentryPage = z.infer<typeof sentryPage>;
