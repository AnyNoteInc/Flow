import { z } from 'zod';
import { sourceIssue, sourceKey, sourceOrigin, sourceRef } from './trust.ts';
import { workflowKey, digest } from './workflows.ts';
import { rolePreset } from './preferences.ts';
import { externalServerName } from './tools.ts';
import { credentialLiteral } from './sensitive.ts';

export const documentText = z.string().min(1).max(65536)
  .refine(text => !/[\0\u202a-\u202e\u2066-\u2069]/u.test(text) && !credentialLiteral(text));
const field = z.string().trim().min(1).max(300).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value) && !credentialLiteral(value));
export const skillInfo = z.strictObject({
  kind: z.literal('skill'), name: workflowKey, description: field, instructions: documentText,
});
export const profileInfo = z.strictObject({
  kind: z.literal('profile'), name: workflowKey, title: field, model: rolePreset.shape.model.optional(),
  skills: z.array(workflowKey).max(20), mcp: z.array(externalServerName).max(24),
  sandbox: z.enum(['read-only', 'workspace-write']), computerUse: z.boolean(), instructions: documentText,
}).refine(value => new Set(value.skills).size === value.skills.length && new Set(value.mcp).size === value.mcp.length);
export const profileDocument = z.discriminatedUnion('kind', [profileInfo, skillInfo]);
export const profileKind = z.enum(['profile', 'skill']);
export const profileRow = sourceRef.extend({
  kind: profileKind, origin: sourceOrigin, name: workflowKey,
  status: z.enum(['builtin', 'plain', 'pending', 'approved', 'revoked', 'invalid']),
  canRestore: z.boolean(), scripted: z.boolean(), note: field.optional(),
});
export const profileDirectory = z.strictObject({
  rows: z.array(profileRow).max(4096), errors: z.array(sourceIssue).max(200),
});
export const profileCard = z.strictObject({
  row: profileRow, details: profileDocument.optional(), markdown: documentText.optional(),
  files: z.array(z.strictObject({ path: sourceKey, digest, text: z.string().max(65536).refine(text => !/[\0\u202a-\u202e\u2066-\u2069]/u.test(text)), directory: z.boolean() })).max(128),
});
export const profileQuery = z.strictObject({ generation: z.int().nonnegative(), project: workflowKey.optional() });
export const profileRead = profileQuery.extend({ ref: sourceRef });
export const profileAction = profileRead.extend({ action: z.enum(['approve', 'revoke', 'restore']) });
export const profileSave = profileQuery.extend({
  expected: sourceRef.nullable(), kind: profileKind, name: workflowKey, markdown: documentText,
});
export type ProfileQuery = z.infer<typeof profileQuery>;
export type ProfileRead = z.infer<typeof profileRead>;
export type ProfileSave = z.infer<typeof profileSave>;
export type ProfileAction = z.infer<typeof profileAction>;
export type ProfileRow = z.infer<typeof profileRow>;
export type ProfileCard = z.infer<typeof profileCard>;
export type ProfileInfo = z.infer<typeof profileInfo>;
export type SkillInfo = z.infer<typeof skillInfo>;
export type ProfileDocument = z.infer<typeof profileDocument>;


// Private boundary between the core and codex-host. No caller-provided file
// paths, script bodies, credentials or attachment bytes travel in this packet.
export const boundProfile = z.strictObject({
  slot: z.uuid(), seal: digest, revision: digest, name: workflowKey, model: rolePreset.shape.model,
  effort: rolePreset.shape.effort, sandbox: z.enum(['read-only', 'workspace-write']),
  computerUse: z.boolean(), instructions: documentText, common: documentText,
  servers: z.array(externalServerName).max(24),
  skills: z.array(skillInfo.pick({ name: true, description: true }).extend({
    revision: digest, requested: z.boolean(),
  })).max(20),
});
export type BoundProfile = z.infer<typeof boundProfile>;
