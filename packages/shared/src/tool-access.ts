import { z } from 'zod';
import { sourceRef } from './trust.ts';
import { digest, workflowKey } from './workflows.ts';
import { externalToolName, remoteToolName, toolPolicy, toolRole } from './tools.ts';
import { memoryText } from './memory.ts';
import { credentialLiteral } from './sensitive.ts';

export const toolTarget = sourceRef.extend({
  name: externalToolName, tool: remoteToolName, role: toolRole,
});
export const externalPermission = toolTarget.extend({
  selected: toolPolicy, effective: toolPolicy, requiresReview: z.boolean(),
  exampleTarget: z.string().regex(/^[A-Z]{1,12}-[0-9]{1,10}$/).optional(),
  domain: z.string().max(180), domainPolicy: toolPolicy,
});
export const toolMatrix = z.strictObject({
  epoch: z.int().nonnegative(), entries: z.array(externalPermission).max(1024),
});
export const editExternalPermission = toolTarget.extend({
  generation: z.int().nonnegative(), epoch: z.int().nonnegative(),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('policy'), policy: toolPolicy }),
    z.strictObject({ kind: z.literal('domain'), policy: toolPolicy }),
  ]),
});
export const toolReview = z.strictObject({
  id: z.uuid(), version: z.literal(1), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  target: toolTarget, endpoint: z.string().max(300).refine(value => !credentialLiteral(value)),
  args: z.array(z.string().max(128)).max(20), threadId: z.uuid(), runId: z.uuid().optional(),
  project: workflowKey.optional(), workflow: workflowKey.optional(), epoch: z.int().nonnegative(),
  input: z.record(z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/), memoryText.max(400)),
});
export const toolCard = z.strictObject({
  id: z.uuid(), version: z.literal(1), digest, createdAt: z.iso.datetime(), status: z.literal('pending'), toolRequest: toolReview,
});
export const toolChoice = z.strictObject({
  generation: z.int().nonnegative(), id: z.uuid(), version: z.literal(1), digest, decision: z.enum(['approve', 'reject']),
});
export type ToolReview = z.infer<typeof toolReview>;
export type ToolCard = z.infer<typeof toolCard>;
export type ToolChoice = z.infer<typeof toolChoice>;
export type ToolMatrix = z.infer<typeof toolMatrix>;
export type EditExternalPermission = z.infer<typeof editExternalPermission>;
export type ExternalPermission = z.infer<typeof externalPermission>;
