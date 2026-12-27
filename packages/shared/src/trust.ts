import { z } from 'zod';
import { credentialLiteral } from './sensitive.ts';
import { externalServerName, remoteToolName, toolRole } from './tools.ts';
import { digest, workflowKey } from './workflows.ts';
import { visibleText, withoutVariables } from './server-file.ts';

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

// S8-06: MCP servers. The window gets names, words and reasons: never the value of a key or of a variable.
const shown = (max: number) => z.string().min(1).max(max).refine(value => visibleText(value) && !credentialLiteral(withoutVariables(value)));
/** Every reason has words and a button in the window. */
export const serverReason = z.enum([
  'account', 'stale', 'busy', 'gateway', 'declined', 'file', 'name', 'limit', 'desktop',
  'program', 'folder', 'exited', 'address', 'refused', 'blocked', 'certificate', 'http', 'timeout', 'protocol', 'tooLarge', 'noTools', 'notListed',
  'key', 'keyFormat', 'rejected', 'signIn', 'registration', 'browser', 'vault',
]);
export type ServerReason = z.infer<typeof serverReason>;
/** What the server itself says about a tool. */
export const serverToolAccess = z.enum(['read', 'write', 'unknown']);
export type ServerToolAccess = z.infer<typeof serverToolAccess>;
export const serverTool = z.strictObject({
  /** The alias the model sees, and the name the server itself uses. */
  name: remoteToolName, wire: shown(128), title: shown(128).optional(), description: z.string().max(500).refine(visibleText),
  access: serverToolAccess,
  /** Its parameters cannot be given to an agent, so it is shown and never offered. */
  unusable: z.literal(true).optional(),
});
export type ServerTool = z.infer<typeof serverTool>;
export const maxServerTools = 512;
/** What the core remembers of a server between starts (S8-06). It never holds a key, only that there is one. */
export const serverMemory = z.strictObject({
  keys: z.record(digest, z.boolean()).default({}), signedIn: z.boolean().default(false), checkedAt: z.iso.datetime().optional(),
  tools: z.array(serverTool.omit({ description: true }).extend({ about: z.string().max(1024), schema: z.object({ type: z.literal('object') }).catchall(z.json()).optional() })).max(maxServerTools).default([]),
  removed: z.array(shown(128)).max(maxServerTools).default([]),
  /** The program the person saw when they agreed: another one under the same command is asked about again. */
  program: z.string().max(4096).optional(),
  /** Another server had this place and its short name before. */
  replaced: z.boolean().default(false),
});
/** The short name of a server for good: `former` are those its file had for other servers, which nobody gets again (S8-06). */
export const serverAliasRecord = z.strictObject({
  name: externalServerName, layer: z.string().max(80), title: shown(128),
  former: z.array(externalServerName).max(64).default([]), removed: z.literal(true).optional(),
});
export type ServerAliasRecord = z.infer<typeof serverAliasRecord>;
export type ServerMemory = z.infer<typeof serverMemory>;
export const serverKeyLabel = shown(128);
export const serverCard = sourceRef.extend({
  /** `name` is the alias in the tool names, `title` the name in the file. */
  name: externalServerName, title: shown(128), origin: sourceOrigin, transport: z.enum(['stdio', 'http']),
  /** The exact address, or the whole command line. */
  target: shown(4096), folder: shown(1024).optional(), variables: z.array(shown(128)).max(64),
  keys: z.array(z.strictObject({ label: serverKeyLabel, saved: z.boolean() })).max(64),
  /** Signed in through the browser. */
  signedIn: z.boolean(),
  status: z.enum(['on', 'off', 'new', 'changed', 'key', 'signIn', 'failed']),
  /** The person has agreed to exactly this address or command. */
  agreed: z.boolean(),
  reason: serverReason.optional(), detail: z.string().max(300).refine(visibleText).optional(),
  tools: z.array(serverTool).max(maxServerTools), removed: z.array(shown(128)).max(maxServerTools), checkedAt: z.iso.datetime().optional(),
  roles: z.array(toolRole).max(5), projects: z.array(workflowKey).max(50), workflows: z.array(workflowKey).max(50),
});
export type ServerCard = z.infer<typeof serverCard>;
export const serverDirectory = z.strictObject({
  items: z.array(serverCard).max(64), errors: z.array(sourceIssue).max(128),
});
export type ServerDirectory = z.infer<typeof serverDirectory>;
/** What a person can act on is a result with a reason, never an exception. The list is the one after the action. */
export const serverOutcome = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), directory: serverDirectory, paths: z.array(sourceKey).max(64).optional() }),
  z.strictObject({ ok: z.literal(false), reason: serverReason, detail: z.string().max(300).refine(visibleText).optional(), directory: serverDirectory }),
]);
export type ServerOutcome = z.infer<typeof serverOutcome>;

const generation = z.int().nonnegative();
export const serverAction = sourceRef.extend({ generation });
export type ServerAction = z.infer<typeof serverAction>;
/** Several servers at once, for a profile that already has them (S8-06). */
export const serverActions = z.strictObject({ generation, servers: z.array(sourceRef).min(1).max(64) });
export type ServerActions = z.infer<typeof serverActions>;
export const serverAuthentication = serverAction.extend({ action: z.enum(['signIn', 'signOut']) });
export type ServerAuthentication = z.infer<typeof serverAuthentication>;
/** A key goes to the core once and never comes back. */
export const serverKeyValue = z.string().min(1).max(16_384).refine(value => !value.includes('\0'));
export const serverKeyInput = serverAction.extend({
  value: serverKeyValue, label: serverKeyLabel.optional(),
  /** For an address without a declared key: the header that carries it, Authorization when absent. */
  header: z.string().regex(/^[A-Za-z][\w-]{0,63}$/).optional(),
});
export type ServerKeyInput = z.infer<typeof serverKeyInput>;
/** What the person pasted: an address, a command, or a block of Codex, Claude or Cursor. It may hold keys. */
export const serverText = z.strictObject({ generation, text: z.string().min(1).max(65_536) });
export type ServerText = z.infer<typeof serverText>;
export const maxPastedServers = 16;
const draftName = z.string().trim().min(1).max(64).refine(value => visibleText(value) && !value.includes('${secret:') && !credentialLiteral(value));
export const serverDraft = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), name: draftName, transport: z.enum(['stdio', 'http']), target: shown(4096), folder: shown(1024).optional(),
    variables: z.array(shown(128)).max(64),
    /** `given`: the text already holds the value; it goes to the keychain, not to the file. */
    keys: z.array(z.strictObject({ label: serverKeyLabel, given: z.boolean() })).max(64),
    /** A server of this name exists already. */
    taken: z.boolean() }),
  z.strictObject({ ok: z.literal(false), name: z.string().max(64), message: z.string().max(300) }),
]);
export type ServerDraft = z.infer<typeof serverDraft>;
export const serverInspection = z.strictObject({
  servers: z.array(serverDraft).max(maxPastedServers),
  /** Why the text is not a server. */
  message: z.string().max(300).optional(),
});
export type ServerInspection = z.infer<typeof serverInspection>;
export const serverSave = serverText.extend({
  servers: z.array(z.strictObject({
    /** Its place in the answer of `mcp.inspect` for the same text. */
    index: z.int().nonnegative().max(maxPastedServers - 1), name: draftName,
    keys: z.record(serverKeyLabel, serverKeyValue).refine(keys => Object.keys(keys).length <= 64).optional(), replace: z.literal(true).optional(),
  })).min(1).max(maxPastedServers).refine(items => new Set(items.map(item => item.index)).size === items.length),
});
export type ServerSave = z.infer<typeof serverSave>;
export type SourceOrigin = z.infer<typeof sourceOrigin>;
export type SourceRef = z.infer<typeof sourceRef>;
export type SourceIssue = z.infer<typeof sourceIssue>;
