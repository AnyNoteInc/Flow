import { toolRole } from './tools.ts';
import { z } from 'zod';
import { visibleField } from './execution.ts';
import {
  observationDefinition, observationHit, observationInput, observationPatch, type ObservationDefinition, type ObservationHit, type ObservationInput, type ObservationPatch,
} from './observation-records.ts';
import { commChannel, type CommChannel, digest, editableWorkflowId, graphRevision, plainInstruction, projectName, referenceName, sourceKind } from './workflows.ts';

const time = z.iso.datetime({ offset: true });
const revision = z.int().positive();
export const watchChannels = z.enum([...sourceKind.options,...commChannel.options]);
const conditions = {
  'mattermost.reply':'mattermost','mattermost.mention':'mattermost','mail.reply':'mail','telegram.reply':'telegram',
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
  return !meaning || event === 'issue.comment' || event === 'mr.comment' || commChannel.safeParse(watchSource(event)).success;
});
export const watchAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('notify') }),
  z.strictObject({ kind: z.literal('suggest') }),
  z.strictObject({ kind: z.literal('draft') }),
  z.strictObject({ kind:z.literal('escalate') }),
  z.strictObject({ kind: z.literal('run'), id: editableWorkflowId, version: graphRevision }),
]);
export const watchInput = z.strictObject({
  source: watchChannels, target: referenceName, project: projectName, condition: watchCondition,
  repeat: z.boolean(), expiresAt: time.optional(), action: watchAction, onExpiry: z.enum(['notify', 'draft','escalate']),
}).refine(input => watchSource(input.condition.event) === input.source &&
  (!commChannel.safeParse(input.source).success || (input.project==='messages' && z.uuid().safeParse(input.target).success)));
export const watchPatch = z.strictObject({
  revision, condition: watchCondition.optional(), action: watchAction.optional(), repeat: z.boolean().optional(),
  expiresAt: time.optional(), onExpiry: z.enum(['notify', 'draft','escalate']).optional(),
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
  id: z.uuid(), watchId: z.uuid(), revision, messageDigest:digest.optional(),accessRevision:revision.optional(),eventId: z.uuid().optional(), runId: z.uuid().optional(),
  source: watchChannels, project: projectName, target: referenceName, creator, expired: z.boolean(),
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

export const watchTools = {
  watch_create: z.strictObject(watchInput.shape).refine(input=>watchSource(input.condition.event)===input.source &&
    (!commChannel.safeParse(input.source).success || input.project==='messages')),
  watch_list: z.strictObject({ source: watchChannels.optional(), target: referenceName.optional(), limit: z.int().min(1).max(50).optional() }),
  watch_get: watchRef.pick({ id: true }),
  watch_update: z.strictObject({ id: z.uuid(), patch: watchPatch }),
  watch_cancel: watchRef,
};

export const watchSnapshot = z.strictObject({
  id: z.uuid(), version: revision, createdAt: time, hit: z.union([observationHit, watchHit]),
  status: z.enum(['pending', 'read', 'rejected', 'applying', 'approved', 'expired']),
  launch: z.strictObject({ runId: z.uuid(), rights: digest }).optional(),
}).refine(item => item.hit.id === item.id && item.createdAt === item.hit.at &&
  (item.hit.action.kind === 'run') === !!item.launch);
export const watchCard = watchSnapshot.safeExtend({ digest });
export const watchDecision = z.strictObject({
  id: z.uuid(), version: revision, digest, decision: z.enum(['read', 'approve', 'reject', 'retry']),
});
export type WatchCard = z.infer<typeof watchCard>;
export type WatchDecision = z.infer<typeof watchDecision>;
/** A card of an observation of anything (S8-10), and one of the training profile's events. */
export type ObservedCard = WatchCard & { hit: ObservationHit };
export type EventCard = WatchCard & { hit: WatchHit };
export const observedCard = (card: WatchCard): card is ObservedCard => 'version' in card.hit;
export const eventCard = (card: WatchCard): card is EventCard => !('version' in card.hit);

export function messageWatch(channel:CommChannel,thread:string) {
  const events = {mattermost:'mattermost.reply',mail:'mail.reply',telegram:'telegram.reply'} as const;
  return watchInput.parse({source:channel,project:'messages',target:thread,condition:{event:events[channel]},
    repeat:false,action:{kind:'notify'},onExpiry:'notify'});
}
export function issueStatusWatch(project: string, target: string, value: string) {
  return watchInput.parse({
    source: 'jira', project, target, repeat: false,
    condition: { event: 'issue.status', value }, action: { kind: 'notify' }, onExpiry: 'notify',
  });
}

export const watchOperation = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('create'), input: z.union([observationInput, watchInput]) }),
  z.strictObject({ op: z.literal('update'), previous: z.union([observationDefinition, watchDefinition]), patch: z.union([watchPatch, observationPatch]) }),
  z.strictObject({ op: z.literal('cancel'), previous: z.union([observationDefinition, watchDefinition]) }),
]);
export const watchProposal = z.strictObject({
  operation: watchOperation, role: toolRole, threadId: z.uuid(), runId: z.uuid().optional(), rights: digest,
  /** The chat that hears what became of the card, and whether the person had typed the address there (S8-10). */
  conversation: z.uuid().optional(), own: z.boolean().optional(),
});
export const watchProposalSnapshot = z.strictObject({
  id: z.uuid(), version: revision, createdAt: time, proposal: watchProposal,
  status: z.enum(['pending', 'approved', 'rejected', 'expired']),
});
export const watchProposalCard = watchProposalSnapshot.extend({ digest });
export type WatchOperation = z.infer<typeof watchOperation>;
export type WatchProposal = z.infer<typeof watchProposal>;
export type ObservedOperation = { op: 'create'; input: ObservationInput } | { op: 'update'; previous: ObservationDefinition; patch: ObservationPatch } |
  { op: 'cancel'; previous: ObservationDefinition };
export type EventOperation = { op: 'create'; input: WatchInput } | { op: 'update'; previous: WatchDefinition; patch: WatchPatch } |
  { op: 'cancel'; previous: WatchDefinition };
export const observedOperation = (operation: WatchOperation): operation is WatchOperation & ObservedOperation =>
  'subject' in (operation.op === 'create' ? operation.input : operation.previous);
export const eventOperation = (operation: WatchOperation): operation is WatchOperation & EventOperation => !observedOperation(operation);
export type WatchProposalCard = z.infer<typeof watchProposalCard>;
