import { z } from 'zod';
import { maxServerTools, sourceRef } from './trust.ts';
import { digest, workflowKey } from './workflows.ts';
import { externalReadFailure, externalToolName, remoteToolName, toolPolicy, toolRole } from './tools.ts';
import { credentialLiteral } from './sensitive.ts';

export const toolTarget = sourceRef.extend({
  name: externalToolName, tool: remoteToolName, role: toolRole,
});
export const externalPermission = toolTarget.extend({
  selected: toolPolicy, effective: toolPolicy, requiresReview: z.boolean(),
  domain: z.string().max(180), domainPolicy: toolPolicy,
});
export const maxToolRights = 16_384;
export const toolMatrix = z.strictObject({
  epoch: z.int().nonnegative(), entries: z.array(externalPermission).max(maxToolRights),
});
/** One right for some tools of a server, for the chat and the processes alike (S8-06). `domain`: a limit on the whole address or program. */
export const editServerRights = sourceRef.extend({
  generation: z.int().nonnegative(), epoch: z.int().nonnegative(),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('tools'), tools: z.array(remoteToolName).min(1).max(maxServerTools), policy: toolPolicy }),
    z.strictObject({ kind: z.literal('domain'), policy: toolPolicy }),
  ]),
});
/** A call that waits for the person (S8-06). The core keeps it and makes exactly this call, once, after an approval. */
export const toolReview = z.strictObject({
  id: z.uuid(), version: z.literal(1), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  target: toolTarget, server: z.string().min(1).max(128), endpoint: z.string().max(4096).refine(value => !credentialLiteral(value)), threadId: z.uuid(), runId: z.uuid().optional(),
  /** The saved session of the chat, which the card leads back to. */
  conversation: z.uuid().optional(),
  project: workflowKey.optional(), workflow: workflowKey.optional(),
  input: z.record(z.string().max(256), z.json()).refine(value => JSON.stringify(value).length <= 48 * 1024),
});
/** `unknown`: the call left and nobody knows what the server did with it. It is never repeated. */
export const toolCardStatus = z.enum(['pending', 'applying', 'done', 'failed', 'unknown', 'rejected', 'expired']);
/** `refused`: the server answered with an error. `changed`: the server, its tool or a right is no longer what the agent asked for. */
export const toolCardReason = z.enum([...externalReadFailure.options, 'refused', 'changed', 'elapsed']);
export const toolCard = z.strictObject({
  id: z.uuid(), version: z.literal(1), digest, createdAt: z.iso.datetime(), status: toolCardStatus, toolRequest: toolReview,
  /** The answer of the server is kept until the application closes, never in the database. */
  outcome: z.strictObject({ reason: toolCardReason.optional(), text: z.string().max(4000).optional() }).optional(),
});
export const maxToolCards = 40;
/** Calls one conversation or one run may wait with, so that it cannot take every place. */
export const maxOwnToolCards = 5;
export const toolChoice = z.strictObject({
  generation: z.int().nonnegative(), id: z.uuid(), version: z.literal(1), digest, decision: z.enum(['approve', 'reject']),
});
/** `gone`: decided elsewhere, out of date, or not permitted any more. The card says which. */
export const toolOutcome = z.strictObject({ result: z.enum(['applied', 'gone']) });
export type ToolOutcome = z.infer<typeof toolOutcome>;
export type ToolCardStatus = z.infer<typeof toolCardStatus>;
export type ToolCardReason = z.infer<typeof toolCardReason>;
export type ToolReview = z.infer<typeof toolReview>;
export type ToolCard = z.infer<typeof toolCard>;
export type ToolChoice = z.infer<typeof toolChoice>;
export type ToolMatrix = z.infer<typeof toolMatrix>;
export type EditServerRights = z.infer<typeof editServerRights>;
export type ExternalPermission = z.infer<typeof externalPermission>;
