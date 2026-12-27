import { createHash, randomBytes } from 'node:crypto';
import {
  browserTool, externalDescription, externalLimit, externalReadFailure, externalToolName, type ExternalDescription, type ExternalReadFailure,
  gatewayFrame, internalTool, observabilityTool, toolLease, toolSubject,
  toolImage, type GatewayAnswer, type GatewayFrame, type InternalTool, type McpCall, type McpEndpoint,
  type ToolDescription, type ToolPolicy, type ToolSubject,
} from '@flow/shared';

type Output = Record<string, unknown>;
/** A picture the browser shows the agent rides beside the data, apart from its size and secret checks (S7-08). */
export const toolImageKey = Symbol('tool image');
type Access = 'allowed' | 'asked' | 'denied' | 'failed' | 'completed' | 'cancelled';
export class ToolRefusal extends Error {
  constructor(readonly reason: 'denied' | 'cancelled') { super('Tool not executed'); }
}
export class ExternalReadError extends Error {
  /** `sent`: the call may have reached the server. */
  constructor(readonly reason: ExternalReadFailure, readonly sent = false) { super('External read failed'); }
}
export interface ToolContext {
  subject: ToolSubject;
  signal: AbortSignal;
  decision: 'allow' | 'ask';
  /** Only set by the gateway. An external read attempt is enough to require review. */
  external?: boolean;
  markExternal?: () => void;
  check(): void;
}
export interface InternalOperation {
  description: ToolDescription;
  // Validate the entire payload, including unknown keys, before choosing an operation.
  parse(raw: Output): Output;
  run(args: Output, context: ToolContext): Promise<Output> | Output;
  ask?(args: Output, context: ToolContext): Promise<Output> | Output;
  /** Looks for secrets in the texts itself and names the ones to correct; a silent refusal would lose all of them (S8-09). */
  namesSecrets?: true;
}
export type ToolCatalog = Partial<Record<InternalTool, InternalOperation>>;
export interface ExternalOperation extends Omit<InternalOperation, 'description'> {
  description: ExternalDescription;
  policy(): ToolPolicy;
}
type BoundTool = { operation: ExternalOperation; controller: AbortController; access: 'allow' | 'ask' };
export interface ToolAudit { subject?: Omit<ToolSubject, 'account' | 'session'>; name?: string; status: Access }
interface Options {
  operations: () => ToolCatalog;
  external?: (subject: ToolSubject) => ExternalOperation[];
  isolated?: () => boolean;
  policy: (role: ToolSubject['role'], name: InternalTool) => ToolPolicy;
  audit: (value: ToolAudit) => void;
  sensitive: (value: string) => boolean;
  current: (subject: ToolSubject) => boolean;
  now?: () => number;
  /** How long one turn may use its lease. */
  lifetime?: number;
}
export interface IssueOptions {
  /**
   * A live app-server reads the key once, when its process starts (S6-17.3e4). The turns of one
   * conversation therefore share the key; between turns it opens nothing. It reads the list of tools once
   * as well, so another list comes with another key, and the host starts a new process for it (S8-06).
   */
  stable?: boolean;
  /** While app-server is starting its environment already has the lease, but no tools are available. */
  verified?: () => boolean;
  /** The core's own record of what a call did. The model's text is never the source of a link. */
  completed?: (name: string, args: Output, result: Output) => void;
  /** The conversation is about to hold what a site, a server or a run wrote (S8-07). */
  outside?: () => void;
  /** The time of this turn, when it is not the usual one. */
  lifetime?: number;
}
interface Grant {
  outside?: () => void;
  lifetime: number;
  verified?: () => boolean;
  subject: ToolSubject;
  issued: number;
  externalRead?: boolean;
  controller: AbortController;
  tickets: Set<string>;
  external: Map<string, BoundTool>;
  completed?: IssueOptions['completed'];
}

/** Answers made of Flow's own records. Everything else brings text somebody else wrote. */
const ownContent = /^(?:memory_|workflow_|node_|confirm_|watch_(?:create|update|cancel)$)/;
export const decisions = new Set<InternalTool>(['memory_propose', 'memory_save', 'workflow_publish', 'workflow_unpublish', 'workflow_archive']);
const questions = new Set<InternalTool>(['workflow_run', 'execution_stop', 'execution_retry', 'workflow_triggers']);
export function defaultPolicy(name: InternalTool): ToolPolicy {
  return decisions.has(name) || questions.has(name) ? 'ask' : 'allow';
}

function allowedFor(subject: Pick<ToolSubject, 'area' | 'runId' | 'role'>, name: InternalTool): ToolPolicy {
  // A list to confirm belongs to the person's own chat (S8-08): it is answered on a card there.
  if (name === 'confirm_action' && subject.area !== 'personal') return 'deny';
  // The read-only MCP conversation can only use its reviewed external catalog.
  if (subject.area === 'mcp') return 'deny';
  // S8-07: the ordinary chat has every tool of the application. What cannot be undone stays a decision of the person,
  // and a note is kept through memory_save, never proposed like a step of a run does.
  if (subject.area === 'personal') return name === 'memory_propose' ? 'deny' : 'allow';
  // The built-in browser (S7-08): only a personal chat session with the browser switched on, not the design or watch
  // chats, and the agent of a run's browser step (S7-09).
  if (browserTool.safeParse(name).success) return subject.area === 'browser' &&
    (subject.role === 'chat' ? !subject.runId : !!subject.runId) ? 'allow' : 'deny';
  // An agent in the browser gets the browser and nothing else: no memory either, since pages are untrusted.
  if (subject.area === 'browser') return 'deny';
  // A step of a run reads notes and proposes one; saving several at once is for the person's chat (S8-09).
  if (name.startsWith('memory_')) return subject.runId && name !== 'memory_save' ? 'allow' : 'deny';
  // Reads of the company's Grafana, Elasticsearch and Jaeger (S6-12): everywhere but in observations. The assistant that
  // builds a process sees the names and queries its steps will use (S8-13).
  if (observabilityTool.safeParse(name).success) return subject.area === 'watch' ? 'deny' : 'allow';
  if (subject.area === 'watch') return name.startsWith('watch_') ? 'allow' : 'deny';
  if (name.startsWith('watch_') && !subject.runId) return 'deny';
  if (subject.role === 'chat') return 'allow';
  if (subject.role === 'assistant') return name === 'workflow_create' ? 'deny' : 'allow';
  if (name === 'workflow_update') return 'ask';
  // S8-13: a step may look around, but only at names: `scoped` keeps its reads of a process and its runs to its own.
  if (name.startsWith('watch_') || ['workflow_list', 'workflow_get', 'workflow_history', 'workflow_diff', 'workflow_validate',
    'node_search', 'node_describe', 'execution_list', 'execution_get', 'execution_logs'].includes(name)) return 'allow';
  return 'deny';
}

function scoped(subject: ToolSubject, name: InternalTool, value: Output) {
  if (['role', 'threadId', 'session', 'subject', 'account', 'grant', 'policy', 'actor', 'token'].some(key => Object.hasOwn(value, key)))
    return false;
  if (!subject.workflowId) return true;
  // The names and states of all processes; it takes no arguments.
  if (name === 'workflow_list') return true;
  if (name === 'execution_list') return !value.workflowId || value.workflowId === subject.workflowId;
  if (name.startsWith('workflow_')) {
    const id = value.id ?? (value.graph as { id?: string } | undefined)?.id;
    if (id !== subject.workflowId || (value.graph && (value.graph as { id?: string }).id !== id)) return false;
  }
  if (name.startsWith('execution_') && subject.runId && value.id !== subject.runId) return false;
  return true;
}

export function effectivePolicy(subject: Pick<ToolSubject, 'area' | 'runId' | 'role'>, name: InternalTool, policy: ToolPolicy): ToolPolicy {
  const ceiling = allowedFor(subject, name);
  if (policy === 'deny' || ceiling === 'deny') return 'deny';
  return decisions.has(name) || policy === 'ask' || ceiling === 'ask' ? 'ask' : 'allow';
}

export function toolAuthority(options: Options) {
  const now = options.now ?? Date.now;
  const grants = new Map<string, Grant>();
  // A lease lasts one turn. The maximum externally visible catalog belongs
  // to the conversation and may only lose capabilities between turns, except in the ordinary chat.
  const conversations = new Map<string, Grant['external']>();
  const keys = new Map<string, { key: string; list: string }>();
  const lifetime = options.lifetime ?? 205_000;
  function resetChats() {
    for (const catalog of conversations.values()) for (const tool of catalog.values()) tool.controller.abort();
    conversations.clear();
    keys.clear();
  }
  function revoke(key: string) {
    const grant = grants.get(key);
    grants.delete(key);
    grant?.controller.abort();
  }
  function active(grant: Grant) {
    return !grant.controller.signal.aborted && now() >= grant.issued && now() - grant.issued < grant.lifetime &&
      options.current(grant.subject);
  }
  function decision(subject: ToolSubject, name: InternalTool) {
    return effectivePolicy(subject, name, options.policy(subject.role, name));
  }
  function current(tool: BoundTool) {
    if (tool.controller.signal.aborted) return false;
    try {
      if (options.isolated?.() && safe(tool.operation.description, options.sensitive) &&
          tool.operation.policy() === tool.access) return true;
    } catch { /* permanently withdraw on an unavailable authority */ }
    tool.controller.abort();
    return false;
  }
  function bind(subject: ToolSubject) {
    const map = new Map<string, BoundTool>();
    if (!options.external || !subject.account || subject.area === 'watch' || subject.area === 'browser') return map;
    let operations: ExternalOperation[] = [];
    try { if (options.isolated?.()) operations = options.external(subject); } catch { /* No servers, but every other tool. */ }
    for (const operation of operations) {
      if (map.size >= externalLimit) break;
      // S8-06: one tool that cannot be offered never hides the others.
      try {
        const description = structuredClone(externalDescription.parse(operation.description));
        const access = operation.policy();
        if (access === 'deny' || (access === 'ask' && !operation.ask) || map.has(description.name) || !safe(description, options.sensitive)) continue;
        const { run, ask, parse, policy } = operation;
        map.set(description.name, { operation: { run, ask, parse, policy, description }, controller: new AbortController(), access });
      } catch { /* The next one. */ }
    }
    return map;
  }
  /** What a turn may see now: the tools of the application, then those of the servers. */
  function listed(subject: ToolSubject, external: Grant['external']): (ToolDescription | ExternalDescription)[] {
    const own = Object.values(options.operations()).filter(op => {
      const access = decision(subject, op.description.name);
      return access === 'allow' || (access === 'ask' && !!op.ask);
    });
    return [...own.map(op => op.description), ...[...external.values()].filter(current).map(item => structuredClone(item.operation.description))];
  }
  function issue(endpoint: McpEndpoint, raw: ToolSubject, { stable, completed, verified, outside, lifetime: own = lifetime }: IssueOptions = {}) {
    const subject = Object.freeze(toolSubject.parse(raw));
    for (const [key, old] of grants) {
      if (!active(old) || old.subject.threadId === subject.threadId) revoke(key);
    }
    if (!options.current(subject) || grants.size >= 80) throw new Error('No active account');
    const chat = subject.role === 'chat' && subject.area !== 'watch' && subject.account;
    const identity = JSON.stringify([subject.session, subject.account, subject.threadId, subject.area]);
    // S8-06: the ordinary chat reads its servers anew every turn, so that a server switched on during a session is in the next one.
    const kept = chat && subject.area !== 'personal';
    const catalog = kept ? conversations.get(identity) : undefined;
    const external = catalog ?? (kept && conversations.size >= 128 ? new Map<string, BoundTool>() : bind(subject));
    if (kept && !catalog && conversations.size < 128) conversations.set(identity, external);
    const list = stable ? createHash('sha256').update(JSON.stringify(listed(subject, external))).digest('hex') : '';
    const known = stable ? keys.get(identity) : undefined;
    const key = known?.list === list ? known.key : randomBytes(32).toString('hex');
    if (stable) {
      if (keys.size >= 128 && !known) keys.delete(keys.keys().next().value!);
      keys.set(identity, { key, list });
    }
    const grant: Grant = { subject, verified, issued: now(), externalRead: subject.externalContext, external, tickets: new Set(), controller: new AbortController(), completed, outside, lifetime: own };
    grants.set(key, grant);
    const lease = toolLease.parse({ endpoint, grantToken: key, session: subject.session, threadId: subject.threadId });
    // A late release of an earlier turn must not close the turn that now holds the same key.
    return { lease, release: () => { if (grants.get(key) === grant) revoke(key); else grant.controller.abort(); } };
  }
  async function respond(raw: GatewayFrame): Promise<GatewayAnswer> {
    const { ticket, grantToken: key, threadId, session, call } = gatewayFrame.parse(raw);
    const grant = grants.get(key);
    const subject = grant?.subject;
    const name = internalTool.safeParse(call?.name).data;
    const alias = externalToolName.safeParse(call?.name).data;
    function audit(status: Access) {
      const source = subject && { threadId: subject.threadId, role: subject.role, runId: subject.runId, workflowId: subject.workflowId };
      options.audit({ subject: source, name: name ?? (alias && grant?.external.has(alias) && !options.sensitive(alias) ? alias : undefined), status });
    }
    const refuse = (reason: Access = 'denied'): GatewayAnswer => { audit(reason); return { type: 'refused', ticket }; };
    if (!grant || !subject || !active(grant) || grant.verified?.() === false || subject.threadId !== threadId || subject.session !== session ||
        grant.tickets.has(ticket) || grant.tickets.size >= 128) return refuse();
    grant.tickets.add(ticket);
    const tools = options.operations();
    if (!call) {
      const available = listed(subject, grant.external);
      audit('allowed');
      return { type: 'list', ticket, tools: available };
    }
    const bound = alias && grant.external.get(alias);
    if (!name && (!bound || !current(bound))) return refuse();
    const operation = bound ? bound.operation : name && Object.hasOwn(tools, name) && tools[name];
    const access = bound ? bound.access : name ? decision(subject, name) : 'deny';
    if (!operation || access === 'deny') return refuse();
    const execute = access === 'ask' ? operation.ask : operation.run;
    if (!execute || !safe(call, !bound && operation.namesSecrets ? () => false : options.sensitive)) return refuse();
    let args: Output;
    try { args = operation.parse(call.arguments); } catch { return refuse(); }
    if (name && !scoped(subject, name, args)) return refuse();
    const check = () => {
      if (!active(grant) || grant.verified?.() === false || (bound ? !current(bound) : !name || decision(subject, name) !== access) || grants.get(key) !== grant) throw new ToolRefusal('cancelled');
    };
    try {
      audit(access === 'ask' ? 'asked' : 'allowed');
      check();
      const signal = bound ? AbortSignal.any([grant.controller.signal, bound.controller.signal]) : grant.controller.signal;
      if (bound || (name && !name.startsWith('memory_'))) grant.externalRead = true;
      if (!name || !ownContent.test(name)) grant.outside?.();
      const result = await execute(args, { subject, decision: access, check, signal, external: !!grant.externalRead,
        markExternal: () => { grant.externalRead = true; grant.outside?.(); } });
      check();
      if (!safe(result, options.sensitive)) return refuse();
      const picture = (result as { [toolImageKey]?: unknown })[toolImageKey];
      const image = picture === undefined ? undefined : name === 'browser_screenshot' ? toolImage.safeParse(picture).data : undefined;
      if (picture !== undefined && !image) return refuse('failed');
      audit('completed');
      const called = name ?? alias;
      if (called) try { grant.completed?.(called, args, result); } catch { /* A receipt never changes the outcome of the call. */ }
      return { type: 'output', ticket, data: Object.fromEntries(Object.entries(result)), ...(image && { image }) };
    } catch (error) {
      if (bound && error instanceof ExternalReadError) {
        // Even a failure can reveal information about a source after its grant was revoked.
        try { check(); } catch { return refuse('cancelled'); }
        const reason = externalReadFailure.safeParse(error.reason);
        if (reason.success) {
          audit('failed');
          return { type: 'refused', ticket, reason: reason.data };
        }
      }
      return refuse(error instanceof ToolRefusal ? error.reason : 'failed');
    }
  }
  function refresh() {
    const catalogs = new Set([...conversations.values(), ...Array.from(grants.values(), grant => grant.external)]);
    for (const catalog of catalogs) for (const op of catalog.values()) current(op);
  }
  return { issue, respond, refresh, resetChats, denied: () => options.audit({ status: 'denied' }), clear() { for (const key of grants.keys()) revoke(key); } };
}
function safe(value: McpCall | Output, sensitive: Options['sensitive']) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) <= 256 * 1024 && !sensitive(text);
}
export type ToolAuthority = ReturnType<typeof toolAuthority>;
