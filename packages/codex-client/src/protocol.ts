import { z } from 'zod';
import { computerAppId, computerAppName, computerCall, computerServerName, terminalSize, type ComputerAsk } from '@flow/shared';

// Narrow runtime projections of the pinned app-server schema. In particular,
// account/read never returns email, account IDs or credentials to the host.
const id = z.string().min(1);
/** The one thing the core itself asks the runtime for in an app: how its window looks. The id is checked, so nothing else fits in. */
export const appSnapshot = (app: string) => 'await cua.getApp("' + computerAppId.parse(app) + '")';
const snapshotCode = z.string().regex(/^await cua\.getApp\("[A-Za-z0-9][A-Za-z0-9._-]{0,254}"\)$/);
const empty = z.object({});
const login = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chatgpt'), authUrl: z.url({ protocol: /^https$/ }), loginId: id }),
  z.object({ type: z.literal('apiKey') }),
]);
const turn = z.object({ id, status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']) });
const thread = z.object({ id });
/**
 * S8-08: a thread with Computer Use passes on what its runtime asks before a call in an app. Whatever else would ask
 * is still refused without a question, as in every other thread.
 */
export const promptPolicy = { granular: { mcp_elicitations: true, sandbox_approval: false, rules: false, request_permissions: false, skill_approval: false } } as const;
const policy = z.union([z.literal('never'), z.object({ granular: z.object({ mcp_elicitations: z.literal(true), sandbox_approval: z.literal(false),
  rules: z.literal(false), request_permissions: z.literal(false).default(false), skill_approval: z.literal(false).default(false) }) })]);
const reviewer = z.literal('user').optional();
const opened = z.object({
  thread, model: id, cwd: id,
  approvalPolicy: policy, approvalsReviewer: z.string().optional(),
  sandbox: z.union([z.object({ type: z.literal('readOnly'), networkAccess: z.literal(false) }),
    z.object({ type: z.literal('workspaceWrite'), networkAccess: z.literal(false), writableRoots: z.array(id).default([]) })]),
  activePermissionProfile: z.object({ id }).nullish(),
  instructionSources: z.array(z.string()).default([]),
});
export const protocol = {
  initialize: {
    input: z.object({ clientInfo: z.object({ name: id, title: id, version: id }),
      capabilities: z.object({ experimentalApi: z.boolean() }) }),
    output: z.object({ userAgent: id, codexHome: id }),
  },
  'account/read': {
    input: z.object({ refreshToken: z.boolean() }),
    output: z.object({ account: z.object({ type: z.string(), planType: id.optional(), workspaceName: z.string().nullish() }).nullish(), userId: id.nullish() }),
  },
  'account/login/start': {
    input: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('chatgpt') }),
      z.strictObject({ type: z.literal('apiKey'), apiKey: id }),
    ]),
    output: login,
  },
  'account/login/cancel': { input: z.object({ loginId: id }), output: empty },
  'account/logout': { input: empty, output: empty },
  'thread/memoryMode/set': {
    input: z.strictObject({ threadId: id, mode: z.enum(['enabled', 'disabled']) }), output: empty,
  },
  'thread/memory/read': {
    input: z.strictObject({ threadId: id }), output: z.object({ summary: z.string().nullable() }),
  },
  'thread/unsubscribe': {
    input: z.strictObject({ threadId: id }),
    output: z.object({ status: z.enum(['notLoaded', 'notSubscribed', 'unsubscribed']) }),
  },
  'memory/reset': { input: empty, output: empty },
  'skills/list': {
    input: z.strictObject({ cwds: z.array(id), forceReload: z.boolean() }),
    output: z.object({ data: z.array(z.object({ skills: z.array(z.object({ name: id })) })) }),
  },
  'mcpServerStatus/list': {
    input: z.strictObject({ threadId: id.optional(), serverName: id.optional(), cursor: id.optional() }),
    output: z.object({ data: z.array(z.object({
      name: id, pluginId: id.nullish(), runtimeStatus: id.nullish(), tools: z.record(id, z.unknown()).optional(),
      environmentId: id.nullish(),
      toolsError: z.string().nullish(), authStatus: id.optional(),
    })), nextCursor: id.nullish() }),
  },
  // S6-18, S8-08, S8-10: no generic tool dispatch. Flow itself reads the window of one app and tells the runtime that a
  // turn is over; untrusted text cannot reach the method name or the arguments of either.
  'mcpServer/tool/call': {
    input: z.discriminatedUnion('tool', [
      z.strictObject({ threadId: id, server: z.literal(computerServerName), tool: z.literal('js'),
        arguments: z.strictObject({ code: snapshotCode }) }),
      z.strictObject({ threadId: id, server: z.literal(computerServerName), tool: z.literal('turn_ended'),
        arguments: z.strictObject({ hook_event_name: z.literal('Stop'), session_id: id, turn_id: id }) }),
    ]),
    output: z.object({
      isError: z.boolean().nullish(),
      content: z.array(z.object({ type: id, text: z.string().max(512_000).optional() })).max(128),
    }).transform(({ content, isError }) => isError ? [] :
      content.flatMap(block => block.type === 'text' && block.text ? [block.text] : [])),
  },
  'thread/start': {
    input: z.strictObject({
      // S6-17.3d2: only a live developer thread writes, to its worktree and without network.
      // S6-15: or the permission profile of its configuration, which also limits what the thread reads.
      cwd: id, sandbox: z.enum(['read-only', 'workspace-write']).optional(), approvalPolicy: policy, approvalsReviewer: reviewer,
      model: id.optional(), developerInstructions: id.optional(),
      ephemeral: z.boolean(), config: z.record(z.string(), z.json()),
    }),
    output: opened,
  },
  // S7-03: a reopened session continues its own thread, under the same limits as a new one.
  'thread/resume': {
    input: z.strictObject({
      threadId: id, excludeTurns: z.literal(true), cwd: id, sandbox: z.literal('read-only').optional(), approvalPolicy: policy, approvalsReviewer: reviewer,
      developerInstructions: id.optional(), config: z.record(z.string(), z.json()),
    }),
    output: opened,
  },
  'thread/delete': { input: z.strictObject({ threadId: id }), output: empty },
  'model/list': {
    input: empty,
    output: z.object({ data: z.array(z.object({ id, displayName: z.string(), hidden: z.boolean(), isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: id })), defaultReasoningEffort: id })) }),
  },
  'turn/start': {
    input: z.strictObject({
      // S7-04: both stay with the thread for its later turns.
      model: id.optional(), effort: id.optional(),
      threadId: id, outputSchema: z.record(z.string(), z.json()).optional(),
      input: z.tuple([z.strictObject({ type: z.literal('text'), text: id, text_elements: z.array(z.never()) })])
        .rest(z.strictObject({ type: z.literal('skill'), name: id, path: id })).refine(items => items.length <= 21),
    }),
    output: z.object({ turn }),
  },
  'turn/interrupt': { input: z.object({ threadId: id, turnId: id }), output: empty },
  // S7-06: a terminal of the person. No thread or turn: the output stays between this client and the process.
  'command/exec': {
    input: z.strictObject({
      command: z.array(id).min(1), cwd: id, processId: id, tty: z.literal(true), size: terminalSize,
      sandboxPolicy: z.strictObject({ type: z.literal('dangerFullAccess') }),
      disableTimeout: z.literal(true), disableOutputCap: z.literal(true),
      env: z.record(z.string(), z.string().nullable()),
    }),
    output: z.object({ exitCode: z.int() }),
  },
  'command/exec/write': { input: z.strictObject({ processId: id, deltaBase64: z.string().min(1) }), output: empty },
  'command/exec/resize': { input: z.strictObject({ processId: id, size: terminalSize }), output: empty },
  'command/exec/terminate': { input: z.strictObject({ processId: id }), output: empty },
};

export type Method = keyof typeof protocol;
export type Params<M extends Method> = z.input<(typeof protocol)[M]['input']>;
export type Result<M extends Method> = z.output<(typeof protocol)[M]['output']>;

const message = z.object({ type: z.literal('agentMessage'), id: id.optional(), text: z.string(), phase: z.string().nullish() });
/** A tool of a server while the agent uses it (S8-07). Of its arguments only what the agent calls the step is kept. */
const toolCall = z.object({ type: z.literal('mcpToolCall'), id, server: id, tool: id,
  arguments: z.object({ title: z.string().optional().catch(undefined) }).catch({}) });
export const notification = z.discriminatedUnion('method', [
  z.object({ method: z.literal('item/completed'), params: z.object({
    threadId: id, turnId: id, item: z.discriminatedUnion('type', [message, toolCall]),
  }) }),
  z.object({ method: z.literal('item/started'), params: z.object({ threadId: id, turnId: id, item: toolCall }) }),
  z.object({ method: z.literal('item/agentMessage/delta'), params: z.object({ threadId: id, turnId: id, itemId: id, delta: z.string() }) }),
  z.object({ method: z.literal('thread/tokenUsage/updated'), params: z.object({
    threadId: id, turnId: id,
    tokenUsage: z.object({ last: z.object({ totalTokens: z.int().nonnegative() }), modelContextWindow: z.int().nullish() }),
  }) }),
  z.object({ method: z.literal('turn/completed'), params: z.object({
    threadId: id, turn: turn.extend({ status: turn.shape.status.exclude(['inProgress']) }),
  }) }),
  z.object({ method: z.literal('account/login/completed'), params: z.object({
    success: z.boolean(), loginId: id.nullish(),
    error: z.string().transform(value => /keyring|keychain|persist|saved locally|credential store/i.test(value)
      ? 'credentials' as const : 'failed' as const).nullish(),
  }) }),
  z.object({ method: z.literal('account/updated'), params: empty }),
  z.object({ method: z.literal('command/exec/outputDelta'), params: z.object({ processId: id, deltaBase64: z.string() }) }),
]);
export type Notification = z.infer<typeof notification>;
/** Any other notification of a thread: the turn is alive (S8-07). */
export const activity = z.object({ method: z.string(), params: z.object({ threadId: id }) });

/**
 * S8-08: the one request of the app-server Flow answers. The runtime of Computer Use asks before every call in an app;
 * the message for the person is not used: the core writes its own from the app and the kind of call.
 */
const computerPrompt = z.object({
  method: z.literal('mcpServer/elicitation/request'),
  params: z.object({
    threadId: id, turnId: id.nullish(), serverName: z.literal(computerServerName), mode: z.literal('form'),
    requestedSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).refine(form => !Object.keys(form.properties ?? {}).length),
    _meta: z.object({
      codex_approval_kind: z.literal('mcp_tool_call'), connector_id: z.literal('computer-use'), tool_name: computerCall,
      tool_params: z.strictObject({ app: computerAppId }),
      tool_params_display: z.array(z.object({ name: z.string(), value: z.unknown() })).max(8).optional().catch(undefined),
    }),
  }),
});
export interface ComputerPrompt { threadId: string; turnId?: string; ask: ComputerAsk }
export function readComputerPrompt(raw: unknown): ComputerPrompt | undefined {
  const prompt = computerPrompt.safeParse(raw);
  if (!prompt.success) return undefined;
  const { threadId, turnId, _meta: { tool_name: call, tool_params: { app }, tool_params_display: shown } } = prompt.data.params;
  const name = computerAppName.safeParse(shown?.find(row => row.name === 'app')?.value);
  return { threadId, ...(turnId && { turnId }), ask: { app, name: name.success ? name.data : app.slice(0, 100), call } };
}
