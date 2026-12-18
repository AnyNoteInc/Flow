import { z } from 'zod';
import { visibleField } from './execution.ts';
import { digest, editableWorkflowId, graphRevision, plainInstruction, projectName, referenceName, sourceKind } from './workflows.ts';

const time = z.iso.datetime({ offset: true });
const revision = z.int().positive();
const conditions = {
  'issue.status': 'jira', 'issue.assignee': 'jira', 'issue.field': 'jira', 'issue.comment': 'jira',
  'jql.added': 'jira', 'mr.review': 'gitlab', 'mr.comment': 'gitlab', 'pipeline.status': 'gitlab',
  'issue.regression': 'sentry', 'issue.frequency': 'sentry',
} as const;
export const watchEvents = Object.keys(conditions) as (keyof typeof conditions)[];
export const watchSource = (event: keyof typeof conditions) => conditions[event];
export const watchCondition = z.strictObject({
  event: z.enum(watchEvents), value: referenceName.optional(), field: visibleField.optional(),
  author: referenceName.refine(name => name !== 'self').optional(), contains: plainInstruction.max(100).optional(),
  meaning: plainInstruction.max(250).optional(),
}).refine(condition => {
  const { event, value, field, meaning } = condition;
  if ((event === 'issue.field') !== !!field) return false;
  const status = ['issue.status', 'issue.assignee', 'issue.field', 'mr.review', 'pipeline.status'].includes(event);
  if (status !== !!value) return false;
  if (event === 'mr.review' && !['approved', 'merged', 'changesRequested'].includes(value!)) return false;
  if (event === 'pipeline.status' && !['success', 'running', 'failed'].includes(value!)) return false;
  return !meaning || event === 'issue.comment' || event === 'mr.comment';
});
export const watchAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('notify') }),
  z.strictObject({ kind: z.literal('suggest') }),
  z.strictObject({ kind: z.literal('draft') }),
  z.strictObject({ kind: z.literal('run'), id: editableWorkflowId, version: graphRevision }),
]);
export const watchInput = z.strictObject({
  source: sourceKind, target: referenceName, project: projectName, condition: watchCondition,
  repeat: z.boolean(), expiresAt: time.optional(), action: watchAction, onExpiry: z.enum(['notify', 'draft']),
}).refine(input => watchSource(input.condition.event) === input.source);
export const watchPatch = z.strictObject({
  revision, condition: watchCondition.optional(), action: watchAction.optional(), repeat: z.boolean().optional(),
  expiresAt: time.optional(), onExpiry: z.enum(['notify', 'draft']).optional(),
}).refine(input => Object.values(input).filter(value => value !== undefined).length > 1);
export const watchRef = z.strictObject({ id: z.uuid(), revision });
const creator = z.enum(['user', 'agent', 'process']);
export const watchDefinition = watchInput.safeExtend({
  id: z.uuid(), revision, creator, runId: z.uuid().optional(), threadId: z.uuid().optional(),
  createdAt: time, expiresAt: time, status: z.enum(['waiting', 'triggered', 'expired', 'cancelled']),
});
export const watchView = watchDefinition.safeExtend({
  checkedAt: time.nullable(), error: z.enum(['denied', 'unavailable', 'check']).nullable(),
});
export const watchHit = z.strictObject({
  id: z.uuid(), watchId: z.uuid(), revision, eventId: z.uuid().optional(), runId: z.uuid().optional(),
  source: sourceKind, project: projectName, target: referenceName, creator, expired: z.boolean(),
  at: time, action: watchAction, summary: plainInstruction.max(500),
});
export const watchOwner = digest;
export const watchCheck = z.strictObject({
  meaning: plainInstruction.max(250), text: plainInstruction.max(320),
});
export const watchVerdict = z.strictObject({ match: z.boolean(), summary: plainInstruction.max(300) });
export type WatchInput = z.infer<typeof watchInput>;
export type WatchPatch = z.infer<typeof watchPatch>;
export type WatchDefinition = z.infer<typeof watchDefinition>;
export type WatchCondition = z.infer<typeof watchCondition>;
export type WatchRef = z.infer<typeof watchRef>;
export type WatchView = z.infer<typeof watchView>;
export type WatchHit = z.infer<typeof watchHit>;
export type WatchCheck = z.infer<typeof watchCheck>;
export type WatchVerdict = z.infer<typeof watchVerdict>;
export type WatchAction = z.infer<typeof watchAction>;
