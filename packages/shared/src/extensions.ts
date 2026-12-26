import { z } from 'zod';
import { credentialLiteral } from './sensitive.ts';
import { serviceCheck } from './services.ts';
import { agentRoles } from './preferences.ts';
import { externalServerName } from './tools.ts';
import { commChannel, editableWorkflowId, referenceName, workflowKey } from './workflows.ts';

// S7-12: who uses a role, a skill, an MCP server or a connection. Only ids and names leave the core:
// never a prompt, a path, an address or a secret.
const usageName = z.string().min(1).max(100).refine(value => value === value.trim() && !/[\p{Cc}]/u.test(value) &&
  !value.includes('://') && !credentialLiteral(value));
export const usageRef = z.discriminatedUnion('kind', [
  /** `published`: the published version names it; `draft`: only the unpublished draft does. */
  z.strictObject({ kind: z.literal('workflow'), id: editableWorkflowId, name: usageName, state: z.enum(['draft', 'published']) }),
  z.strictObject({ kind: z.literal('repository'), id: workflowKey }),
  z.strictObject({ kind: z.literal('profile'), name: workflowKey }),
  /** The chat routes that get the server by the access rule, not by the history of sessions. */
  z.strictObject({ kind: z.literal('chat'), route: z.enum(['personal', 'mcp']) }),
  z.strictObject({ kind: z.literal('comms'), channel: commChannel }),
]);
export type UsageRef = z.infer<typeof usageRef>;
const users = z.array(usageRef).max(200);
export const extensionUsage = z.strictObject({
  roles: z.array(z.strictObject({ role: z.enum(agentRoles), users })).max(3),
  /** Skills loaded in Codex (live) or listed by the training profiles (replay). */
  skills: z.array(z.strictObject({ name: workflowKey, users })).max(64),
  servers: z.array(z.strictObject({ name: externalServerName, users })).max(64),
  /** `lastCheck` lives in the core's memory only: after a restart a connection is «Не проверялось». */
  connections: z.array(z.strictObject({ name: referenceName, users, lastCheck: serviceCheck.optional() })).max(64),
});
export type ExtensionUsage = z.infer<typeof extensionUsage>;
