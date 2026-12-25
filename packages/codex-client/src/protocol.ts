import { z } from 'zod';
import { computerPluginName, terminalSize } from '@flow/shared';

// Narrow runtime projections of the pinned app-server schema. In particular,
// account/read never returns email, account IDs or credentials to the host.
const id = z.string().min(1);
export const appleMailSnapshot = 'await cua.getApp("com.apple.mail")';
const empty = z.object({});
const login = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chatgpt'), authUrl: z.url({ protocol: /^https$/ }), loginId: id }),
  z.object({ type: z.literal('apiKey') }),
]);
const turn = z.object({ id, status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']) });
const thread = z.object({ id });
const inventory = z.object({
  marketplaces: z.array(z.object({
    name: id, path: id.nullish(), plugins: z.array(z.object({
      id, name: id, source: z.object({ type: id, path: z.string().nullish() }), installed: z.boolean(), enabled: z.boolean(), localVersion: id.nullish(),
      installPolicy: z.string(), availability: z.string(), disabledReason: z.string().nullish(),
    })),
  })),
});
const opened = z.object({
  thread, model: id, cwd: id,
  approvalPolicy: z.literal('never'),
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
  // S6-18: no generic tool dispatch. These are the only two legal app-state requests,
  // and the untrusted UI text cannot reach the method name or arguments of either.
  'mcpServer/tool/call': {
    input: z.discriminatedUnion('server', [
      z.strictObject({ threadId: id, server: z.literal('cua_repl'), tool: z.literal('js'),
        arguments: z.strictObject({ code: z.literal(appleMailSnapshot) }) }),
      z.strictObject({ threadId: id, server: z.literal('computer-use'), tool: z.literal('get_app_state'),
        arguments: z.strictObject({ app: z.literal('com.apple.mail') }) }),
    ]),
    output: z.object({
      isError: z.boolean().nullish(),
      content: z.array(z.object({ type: id, text: z.string().max(512_000).optional() })).max(128),
    }).transform(({ content, isError }) => isError ? [] :
      content.flatMap(block => block.type === 'text' && block.text ? [block.text] : [])),
  },
  'plugin/installed': {
    input: z.strictObject({ installSuggestionPluginNames: z.array(computerPluginName) }), output: inventory,
  },
  'marketplace/add': {
    input: z.strictObject({ source: id }),
    output: z.object({ marketplaceName: z.literal('openai-bundled'), installedRoot: id }),
  },
  'plugin/install': {
    input: z.strictObject({ marketplacePath: id, pluginName: computerPluginName }),
    output: z.object({ authPolicy: z.enum(['ON_INSTALL', 'ON_USE']) }),
  },
  'config/mcpServer/reload': { input: empty, output: empty },
  'thread/start': {
    input: z.strictObject({
      // S6-17.3d2: only a live developer thread writes, to its worktree and without network.
      // S6-15: or the permission profile of its configuration, which also limits what the thread reads.
      cwd: id, sandbox: z.enum(['read-only', 'workspace-write']).optional(), approvalPolicy: z.literal('never'),
      model: id.optional(), developerInstructions: id.optional(),
      ephemeral: z.boolean(), config: z.record(z.string(), z.json()),
    }),
    output: opened,
  },
  // S7-03: a reopened session continues its own thread, under the same limits as a new one.
  'thread/resume': {
    input: z.strictObject({
      threadId: id, excludeTurns: z.literal(true), cwd: id, sandbox: z.literal('read-only').optional(), approvalPolicy: z.literal('never'),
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

export const notification = z.discriminatedUnion('method', [
  z.object({ method: z.literal('item/completed'), params: z.object({
    threadId: id, turnId: id,
    item: z.object({ type: z.literal('agentMessage'), text: z.string(), phase: z.string().nullish() }),
  }) }),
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
