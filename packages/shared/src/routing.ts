import { z } from 'zod';
import { eventLevel, incomingEvent, runPriority } from './execution.ts';
import { digest, graphRevision, plainInstruction, projectName, referenceName, sourceKind, workflowKey } from './workflows.ts';

export const routeRule = z.strictObject({
  id: workflowKey, revision: z.int().nonnegative(), enabled: z.boolean(),
  source: sourceKind, eventType: referenceName, project: projectName, state: referenceName.optional(),
  minimum: eventLevel.optional(), contains: plainInstruction.max(120).optional(),
  workflowId: workflowKey.refine(id => id !== 'engine-check'), priority: runPriority,
  windowMinutes: z.int().min(1).max(43200), inbox: z.enum(['ask', 'direct']),
}).refine(rule => rule.workflowId !== 'sentry-fix' ||
  (rule.source === 'sentry' && rule.eventType === 'issue.created' && rule.state === 'unresolved'));
export type RouteRule = z.infer<typeof routeRule>;
export function paymentRuleFor(project: string) {
  return routeRule.parse({
    id: 'payment-errors', revision: 1, enabled: true, source: 'sentry', eventType: 'issue.created',
    project, state: 'unresolved', minimum: 'error', workflowId: 'sentry-fix',
    priority: 3, windowMinutes: 1440, inbox: 'direct',
  });
}
export const routedEvent = incomingEvent.safeExtend({ source: sourceKind, eventType: referenceName, externalId: referenceName, fingerprint: digest });
export type RoutedEvent = z.infer<typeof routedEvent>;
export const routeAction = z.strictObject({
  kind: z.literal('route'), runId: z.uuid(), eventId: z.uuid(), rule: routeRule, event: routedEvent, version: graphRevision.nullable(),
});
export type RouteAction = z.infer<typeof routeAction>;
export function matchesEvent(rule: RouteRule, event: RoutedEvent) {
  return !event.change?.baseline && rule.enabled && rule.project === event.project && rule.source === event.source && rule.eventType === event.eventType &&
    (!rule.state || rule.state === event.state) && (!rule.contains || event.title.toLowerCase().includes(rule.contains.toLowerCase())) &&
    (!rule.minimum || (!!event.level && eventLevel.options.indexOf(event.level) >= eventLevel.options.indexOf(rule.minimum)));
}

export const routeResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('skipped') }),
  z.strictObject({ kind: z.literal('pending') }),
  z.strictObject({ kind: z.literal('run'), runId: z.uuid(), workflowId: workflowKey }),
  z.strictObject({ kind: z.literal('card'), cardId: z.uuid(), workflowId: workflowKey }),
]);
export type RouteResult = z.infer<typeof routeResult>;
