import { credentialLiteral } from './sensitive.ts';
import { z } from 'zod';
import { browserTool } from './browser.ts';
import { confirmTool } from './computer.ts';
import { externalServerName } from './server-name.ts';
import { editableWorkflowId, workflowTestTarget } from './workflows.ts';

export const internalTool = z.enum([
  'workflow_list', 'workflow_get', 'workflow_history', 'workflow_diff', 'node_search', 'node_describe',
  'workflow_create', 'workflow_update', 'workflow_validate', 'workflow_restore', 'workflow_test',
  'workflow_publish', 'workflow_unpublish', 'workflow_archive',
  'execution_list', 'execution_get', 'execution_logs', 'workflow_run', 'execution_stop', 'execution_retry',
  'memory_search', 'memory_get', 'memory_list', 'memory_propose', 'memory_save',
  'workflow_triggers', 'watch_create', 'watch_list', 'watch_get', 'watch_update', 'watch_cancel',
  'metrics_dashboards', 'metrics_query', 'logs_search', 'traces_search', 'trace_get',
  ...browserTool.options, ...confirmTool.options,
]);
export type InternalTool = z.infer<typeof internalTool>;
export const toolPolicy = z.enum(['allow', 'ask', 'deny']);
export type ToolPolicy = z.infer<typeof toolPolicy>;
export const toolRole = z.enum(['chat', 'assistant', 'analyst', 'developer', 'reviewer']);
export type ToolRole = z.infer<typeof toolRole>;
const key = z.string().regex(/^[a-f0-9]{64}$/);
export const mcpEndpoint = z.strictObject({ port: z.int().min(1).max(65535), token: key });
export type McpEndpoint = z.infer<typeof mcpEndpoint>;
const binding = z.strictObject({ session: z.uuid(), threadId: z.uuid() });
export const toolSubject = binding.extend({
  profileSlot: z.uuid().optional(), externalContext: z.boolean().optional(), area: z.enum(['watch', 'mcp', 'browser', 'personal']).optional(), account: key.optional(), role: toolRole, runId: z.uuid().optional(), workflowId: editableWorkflowId.optional(),
  // S8-07: the saved session of an ordinary chat, set by the core. Its notes and decisions link back to it.
  conversation: z.uuid().optional(),
  // A chat area belongs to a chat; the browser is also a process run's browser step (S7-09).
}).refine(subject => !subject.area || (!!subject.account && (subject.role === 'chat' || (subject.area === 'browser' && !!subject.runId))))
  .refine(subject => !subject.conversation || subject.area === 'personal')
  .refine(subject => subject.role === 'chat' ? !subject.runId && !subject.workflowId :
  subject.role === 'assistant' ? !subject.runId && !!subject.workflowId : !!subject.runId && !!subject.workflowId);
export type ToolSubject = z.infer<typeof toolSubject>;
export const toolLease = binding.extend({ grantToken: key, endpoint: mcpEndpoint, accepted: workflowTestTarget.optional() });
export type ToolLease = z.infer<typeof toolLease>;
const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/);
export const mcpCall = z.strictObject({ name, arguments: z.record(z.string(), z.unknown()) });
export type McpCall = z.infer<typeof mcpCall>;
export const gatewayFrame = binding.extend({ grantToken: key, ticket: z.uuid(), call: mcpCall.optional() });
export type GatewayFrame = z.infer<typeof gatewayFrame>;
export const toolDescription = z.strictObject({
  name: internalTool, description: z.string().min(1).max(500),
  inputSchema: z.object({ type: z.literal('object') }).catchall(z.unknown()),
});
export type ToolDescription = z.infer<typeof toolDescription>;
export { externalServerName };
export const remoteToolName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
  .refine(value => !credentialLiteral(value) && !internalTool.safeParse(value).success && !['constructor', 'prototype'].includes(value));
export const externalToolName = z.string().regex(/^ext_[a-z][a-z0-9-]{0,23}__[a-z][a-z0-9_]{0,39}$/).refine(value => {
  const i = value.indexOf('__');
  return externalServerName.safeParse(value.slice(4, i)).success && remoteToolName.safeParse(value.slice(i + 2)).success;
});
export function toolAlias(server: string, name: string) {
  return externalToolName.parse('ext_' + externalServerName.parse(server) + '__' + remoteToolName.parse(name));
}
export const externalDescription = toolDescription.extend({ name: externalToolName, description: z.string().min(1).max(1024) });
export type ExternalDescription = z.infer<typeof externalDescription>;
/** Tools of MCP servers one conversation gets at most; the catalog of a turn goes to the model as a whole. */
export const externalLimit = 256;
/** A picture a tool shows the agent, such as a page of the built-in browser. */
export const toolImage = z.strictObject({ mimeType: z.literal('image/jpeg'), data: z.string().min(4).max(400_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) });
export type ToolImage = z.infer<typeof toolImage>;
// Only these categories may cross the gateway. Never forward upstream diagnostics.
export const externalReadFailure = z.enum(['authorization', 'credentialStore', 'offline', 'timeout', 'tooLarge', 'withheld']);
export type ExternalReadFailure = z.infer<typeof externalReadFailure>;
export const gatewayAnswer = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list'), ticket: z.uuid(), tools: z.array(z.union([toolDescription, externalDescription])).max(externalLimit + internalTool.options.length) }),
  z.strictObject({ type: z.literal('output'), ticket: z.uuid(), data: z.record(z.string(), z.unknown()), image: toolImage.optional() }),
  z.strictObject({ type: z.literal('refused'), ticket: z.uuid(), reason: externalReadFailure.optional() }),
]);
export type GatewayAnswer = z.infer<typeof gatewayAnswer>;
export const gatewayDelivery = z.strictObject({ correlation: z.uuid(), answer: gatewayAnswer });
export type GatewayDelivery = z.infer<typeof gatewayDelivery>;
export const gatewayMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready'), endpoint: mcpEndpoint }),
  z.strictObject({ type: z.literal('request'), correlation: z.uuid(), frame: gatewayFrame }),
  z.strictObject({ type: z.literal('denied') }),
  /** S8-06: a program of the person began or ended. The core ends it when the gateway no longer can. */
  z.strictObject({ type: z.literal('program'), pid: z.int().min(2), running: z.boolean() }),
  z.strictObject({ type: z.literal('error') }),
]);
