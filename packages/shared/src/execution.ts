import { observedFacts } from './observations.ts';
import { inputSource, referenceName } from './workflows.ts';
import { credentialLiteral, sensitiveKey } from './sensitive.ts';
import { z } from 'zod';

export const executionMode = z.enum(['live', 'replay']);
export type ExecutionMode = z.infer<typeof executionMode>;

const text = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
export const runStatus = z.enum(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted']);
export const runPriority = z.int().min(0).max(9);
export const eventLevel = z.enum(['debug', 'info', 'warning', 'error', 'fatal']);
export const visibleField = referenceName.refine(key => !sensitiveKey.test(key));
export const eventChange = z.strictObject({
  actor: referenceName, revision: z.int().positive(), commentId: referenceName.optional(),
  field: visibleField.optional(), previous: z.int().nonnegative().optional(), current: z.int().nonnegative().optional(),
  baseline: z.boolean().optional(),
});
export const processEvent = z.strictObject({
  change: eventChange.optional(),
  state: referenceName.optional(), level: eventLevel.optional(),
  source: inputSource, eventType: referenceName.optional(), externalId: referenceName.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  project: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  title: text.max(320),
  time: timestamp,
  /** What an observation found (S8-10): names and values, never the text it read. */
  facts: observedFacts.optional(),
  issue: z.strictObject({
    type: z.literal('issue.created'), externalId: z.string().regex(/^[1-9][0-9]{0,15}$/),
    shortId: z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,12}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    // The connector enforces its own approved host. A stored reference never carries credentials,
    // a query, a fragment or a redirect path. A self-hosted Sentry puts a port and a path such as
    // organizations/<org>/ before issues/ (S6-09).
    link: z.string().max(295).regex(/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::[1-9][0-9]{0,4})?(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,4}\/issues\/[1-9][0-9]{0,15}\/$/)
      .refine(link => !credentialLiteral(link)),
  }).refine(issue => issue.link.endsWith('/issues/' + issue.externalId + '/')).optional(),
});
export const incomingEvent = processEvent.refine(event =>
  ![event.key, event.project, event.title, event.issue?.shortId ?? ''].some(credentialLiteral));
