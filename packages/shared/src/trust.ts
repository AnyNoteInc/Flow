import { z } from 'zod';
import { credentialLiteral } from './sensitive.ts';
import { externalServerName, remoteToolName, toolRole } from './tools.ts';
import { digest, workflowKey } from './workflows.ts';
import { secretRef } from './files.ts';

export const sourceOrigin = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('built-in') }),
  z.strictObject({ kind: z.literal('team'), key: workflowKey }),
  z.strictObject({ kind: z.literal('repo'), key: workflowKey }),
]);
export const sourceKey = z.string().max(180).regex(/^[a-z0-9_-]+(?:[./][a-z0-9_-]+)*$/i)
  .refine(path => path.split('/').every(part => !credentialLiteral(part)));
export const sourceRef = z.strictObject({ path: sourceKey, revision: z.int().positive(), digest });
export const sourceIssue = z.strictObject({
  path: sourceKey, line: z.int().positive(), message: z.string().max(300), retained: z.boolean(),
});
const names = z.array(remoteToolName).max(24).refine(items => new Set(items).size === items.length);
export const serverSnapshot = z.strictObject({
  origin: sourceOrigin, name: externalServerName, transport: z.enum(['stdio', 'https']),
  target: z.string().min(1).max(300), args: z.array(z.string().max(128)).max(20),
  environment: z.array(z.strictObject({ name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), ref: secretRef })).max(16),
  credentials: secretRef.optional(), scripts: z.array(z.strictObject({ path: sourceKey, digest })).max(12),
  requested: names.nullable(), disabled: names, ask: names, roles: z.array(toolRole).max(5),
  projects: z.array(workflowKey).max(50), workflows: z.array(workflowKey).max(50),
});
export const serverCard = sourceRef.extend({
  server: serverSnapshot, tools: names,
  oauth: z.literal('context7').optional(),
  status: z.enum(['unknown', 'pending', 'approved', 'revoked', 'unsupported', 'offline']),
});
export const serverDirectory = z.strictObject({
  items: z.array(serverCard).max(64), errors: z.array(sourceIssue).max(128),
});
// Read-only inventory. It must not expose arguments, environment, paths to binaries or credentials.
export const serverImport = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(value => !credentialLiteral(value)),
  path: sourceKey, transport: z.enum(['https', 'stdio']),
  target: z.string().min(1).max(300).refine(value => !credentialLiteral(value)),
  enabled: z.boolean(), kind: z.enum(['desktop', 'litellm', 'standard']), secretRequired: z.boolean(),
}).refine(({ target, transport }) => {
  if (transport === 'stdio') return /^[a-z0-9_-][a-z0-9_.-]{0,127}$/i.test(target);
  return URL.canParse(target) && target.startsWith('https://') && new URL(target).origin === target;
});
export const serverImports = z.strictObject({
  items: z.array(serverImport).max(64), errors: z.array(sourceIssue).max(128),
});
export type ServerImports = z.infer<typeof serverImports>;
export const serverDecision = sourceRef.extend({ generation: z.int().nonnegative(), action: z.enum(['discover', 'approve', 'revoke']) });
export const serverAuthentication = sourceRef.extend({
  generation: z.int().nonnegative(), path: z.literal('mcp/context7.toml'), action: z.enum(['signIn', 'signOut']),
});
export type ServerAuthentication = z.infer<typeof serverAuthentication>;
export type SourceOrigin = z.infer<typeof sourceOrigin>;
export type SourceRef = z.infer<typeof sourceRef>;
export type SourceIssue = z.infer<typeof sourceIssue>;
export type ServerCard = z.infer<typeof serverCard>;
export type ServerSnapshot = z.infer<typeof serverSnapshot>;
export type ServerDecision = z.infer<typeof serverDecision>;
export type ServerDirectory = z.infer<typeof serverDirectory>;
