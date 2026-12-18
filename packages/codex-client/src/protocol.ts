import { z } from 'zod';

// Narrow runtime projections of the pinned app-server schema. In particular,
// account/read never returns email, account IDs or credentials to the host.
const id = z.string().min(1);
const empty = z.object({});
const login = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chatgpt'), authUrl: z.url({ protocol: /^https$/ }), loginId: id }),
  z.object({ type: z.literal('apiKey') }),
]);
const turn = z.object({ id, status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']) });
const thread = z.object({ id });
export const protocol = {
  initialize: {
    input: z.object({ clientInfo: z.object({ name: id, title: id, version: id }),
      capabilities: z.object({ experimentalApi: z.boolean() }) }),
    output: z.object({ userAgent: id, codexHome: id }),
  },
  'account/read': {
    input: z.object({ refreshToken: z.boolean() }),
    output: z.object({ account: z.object({ type: z.string() }).nullish(), userId: id.nullish() }),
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
    })), nextCursor: id.nullish() }),
  },
  'thread/start': {
    input: z.strictObject({
      cwd: id, sandbox: z.literal('read-only'), approvalPolicy: z.literal('never'),
      ephemeral: z.boolean(), config: z.record(z.string(), z.json()),
    }),
    output: z.object({
      thread, model: id, cwd: id,
      approvalPolicy: z.literal('never'),
      sandbox: z.object({ type: z.literal('readOnly'), networkAccess: z.literal(false) }),
      instructionSources: z.array(z.string()).default([]),
    }),
  },
  'turn/start': {
    input: z.strictObject({
      threadId: id,
      input: z.array(z.strictObject({ type: z.literal('text'), text: id, text_elements: z.array(z.never()) })).length(1),
    }),
    output: z.object({ turn }),
  },
  'turn/interrupt': { input: z.object({ threadId: id, turnId: id }), output: empty },
};

export type Method = keyof typeof protocol;
export type Params<M extends Method> = z.input<(typeof protocol)[M]['input']>;
export type Result<M extends Method> = z.output<(typeof protocol)[M]['output']>;

export const notification = z.discriminatedUnion('method', [
  z.object({ method: z.literal('item/completed'), params: z.object({
    threadId: id, turnId: id,
    item: z.object({ type: z.literal('agentMessage'), text: z.string(), phase: z.string().nullish() }),
  }) }),
  z.object({ method: z.literal('turn/completed'), params: z.object({ threadId: id, turn }) }),
  z.object({ method: z.literal('account/login/completed'), params: z.object({ success: z.boolean(), loginId: id.nullish() }) }),
  z.object({ method: z.literal('account/updated'), params: empty }),
]);
export type Notification = z.infer<typeof notification>;
