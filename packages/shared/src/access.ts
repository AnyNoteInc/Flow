import { z } from 'zod';
import { internalTool, toolPolicy, toolRole } from './tools.ts';
import { sourceKind } from './workflows.ts';

export const pollMinutes = z.int().min(1).max(5);
export const workspaceLocation = z.enum(['workspace', 'workspace-alt']);
export const runRetentionDays = z.int().min(1).max(3650);
/** The longest term: nothing is removed. Outside the training profile this is the default, until the person chooses a term (S8-13). */
export const runsForever = 3650;
export const watchLimits = z.strictObject({
  days: z.int().min(1).max(365), maximum: z.int().min(1).max(500), semantic: z.boolean(),
  minutes: pollMinutes, location: z.enum(['inbox', 'both']),
  /** Checks by Codex of all observations in a day (S8-10); absent means `standardChecks`. */
  checksPerDay: z.int().min(0).max(1000).optional(),
});
export const standardLimits = watchLimits.parse({ days: 14, maximum: 100, semantic: true, minutes: 1, location: 'both' });
/** One observation asks Codex no more than `each` times a day, all of them no more than `day`. */
export const standardChecks = { each: 24, day: 100 };
export const sourcePreference = z.strictObject({
  source: sourceKind, minutes: pollMinutes, enabled: z.boolean(), useReference: z.boolean(),
});
const epoch = z.int().nonnegative();
export const accessEdit = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tool'), epoch, role: toolRole, name: internalTool, policy: toolPolicy }),
  z.strictObject({ kind: z.literal('domain'), epoch, source: sourceKind, enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('application'), epoch, enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('repo'), epoch, enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('source'), epoch, connection: sourcePreference }),
]);
export const toolAccess = z.strictObject({
  role: toolRole, name: internalTool, selected: toolPolicy, effective: toolPolicy,
  choices: z.array(toolPolicy).min(1).max(3), description: z.string().min(1).max(500),
});
export const accessSettings = z.strictObject({
  epoch, application: z.boolean(), repo: z.boolean(), tools: z.array(toolAccess).max(250),
  connections: z.array(sourcePreference.extend({
    permitted: z.boolean(), online: z.boolean(), effectiveMinutes: pollMinutes,
  })).max(3),
});
export const backupFile = z.string().regex(/^backups\/(?:manual|before-reset|before-import|before-restore)-[a-f0-9-]{36}\.db$/);
export const restorePath = z.union([backupFile, z.string().regex(/^backups\/flow-\d{4}-\d{2}-\d{2}(?:-[a-f0-9-]{36})?\.db$/)]);
export const backupRef = z.strictObject({ path: restorePath, digest: z.string().regex(/^[a-f0-9]{64}$/) });
export const backupEntry = backupRef.extend({ createdAt: z.iso.datetime(), bytes: z.int().positive() });
export const backupList = z.strictObject({
  available: z.boolean(), daily: z.int().positive(), entries: z.array(backupEntry).max(100),
});
export type BackupRef = z.infer<typeof backupRef>;
export type BackupEntry = z.infer<typeof backupEntry>;
export type BackupList = z.infer<typeof backupList>;
export const resetResult = z.discriminatedUnion('confirmed', [
  z.strictObject({ confirmed: z.literal(false) }),
  z.strictObject({ confirmed: z.literal(true), backup: backupFile }),
]);
export const storageSummary = z.strictObject({
  resetAvailable: z.boolean(), backups: z.int().nonnegative(), lastBackup: z.iso.datetime().nullable(),
  runRetentionDays, workspace: workspaceLocation,
});
export type WorkspaceLocation = z.infer<typeof workspaceLocation>;
export type SourcePreference = z.infer<typeof sourcePreference>;
export type AccessEdit = z.infer<typeof accessEdit>;
export type AccessSettings = z.infer<typeof accessSettings>;
export type ToolAccess = z.infer<typeof toolAccess>;
export type StorageSummary = z.infer<typeof storageSummary>;
export type WatchLimits = z.infer<typeof watchLimits>;
