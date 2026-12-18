import { z } from 'zod';
import { digest, workflowKey } from './workflows.ts';
import { sourceIssue, sourceKey, sourceOrigin } from './trust.ts';

// Relative names only. The renderer never supplies file contents to this API.
export const materialKind = z.enum(['profile', 'skill', 'server', 'workflow']);
export const material = z.strictObject({
  name: workflowKey, kind: materialKind, path: sourceKey, origin: sourceOrigin, digest,
});
export const layerView = z.strictObject({
  selected: z.array(material).max(4096), errors: z.array(sourceIssue).max(200),
});
export const teamFile = z.strictObject({
  path: sourceKey, fingerprint: digest.optional(), executable: z.boolean().optional(), text: z.string().max(65536), directory: z.boolean(),
});
export const teamFiles = z.array(teamFile).max(128).refine(rows =>
  new Set(rows.map(row => row.path.toLowerCase())).size === rows.length &&
  rows.reduce((total, row) => total + row.text.length, 0) <= 524288);
export const teamRef = z.strictObject({ name: workflowKey, revision: z.int().positive(), digest });
export const teamView = teamRef.extend({
  state: z.enum(['pending', 'approved', 'rejected', 'revoked']),
  damaged: z.boolean(), active: digest.nullable(), previous: digest.nullable(),
  differences: z.array(z.strictObject({ path: sourceKey, change: z.enum(['added', 'removed', 'changed']) })).max(256),
  items: z.array(material).max(128),
});
export const teamList = layerView.extend({ teams: z.array(teamView).max(24) });
export const teamAction = teamRef.extend({
  generation: z.int().nonnegative(), decision: z.enum(['approve', 'reject', 'revoke', 'rollback']),
});
export type TeamAction = z.infer<typeof teamAction>;
export type TeamFile = z.infer<typeof teamFile>;
export type TeamView = z.infer<typeof teamView>;
export type TeamRef = z.infer<typeof teamRef>;
export type Material = z.infer<typeof material>;
