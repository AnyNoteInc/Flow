import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { ToolRefusal, type ExternalOperation, type ToolContext } from '@flow/mcp';
import {
  externalLimit, mailSource, maxToolRights, toolAlias, toolMatrix, type EditServerRights, type ExternalPermission, type ServerCard,
  type ToolPolicy, type ToolRole, type ToolSubject,
} from '@flow/shared';
import type { Handlers } from './gateway';
import type { ScheduledOperation } from './watch-read';
import type { McpServers } from './mcp-servers';
import { readArguments } from './mcp-reads';
import { toolSchema, type StoredTool } from './server-tools';
import { authorizedStep } from './agent-scope';
import { storedCalls, type Decided } from './stored-calls';

interface Options {
  home: string; db: Storage; servers: Pick<McpServers, 'known' | 'active' | 'offered' | 'call'>; redactor: Redactor;
  owner: (generation?: number) => string | undefined;
  current: (subject: ToolSubject) => boolean;
  /** Servers can be reached at all: for a reading without a turn. */
  ready: () => boolean;
  /** The training build: the approved profile of a role may bring servers of its own. */
  permits?: (subject: ToolSubject, card: ServerCard) => boolean;
  reviewed: Parameters<typeof storedCalls>[0]['log'];
  /** What became of a call that waited for the person (S8-06). */
  decided: (result: Decided) => void;
  changed: () => void;
  permissionsChanged: () => void;
  now?: () => number;
}

/** What the servers of one turn may add to the context of the model before their texts are shortened. */
const maxCatalog = 200 * 1024;

export function externalTools(options: Options) {
  const { home, db, servers, owner, redactor, current, changed, permissionsChanged } = options;
  const now = options.now ?? Date.now;
  // The decision is about this call, not about the turn that asked for it: that one has ended.
  const calls = storedCalls({ store: db.toolActions, servers, owner, now, changed, decided: options.decided, log: options.reviewed, sensitive: redactor.containsSecret,
    allowed(subject, card, tool) {
      const offer = subject.account && servers.offered(subject.account, card, tool.wire);
      try { return !!offer && isDeepStrictEqual(offer.tool.schema, tool.schema) && access(subject, card, tool) !== 'deny'; } catch { return false; }
    } });

  function user(generation: number) {
    const value = owner(generation);
    if (!value) throw new ToolRefusal('denied');
    return value;
  }
  /** A right belongs to the server's own tool in its own file, whatever short names the model sees now. */
  const rightOf = (card: ServerCard, role: ToolRole, { name, wire }: Pick<StoredTool, 'name' | 'wire'>) => ({ role, path: card.path, wire, name: toolAlias(card.name, name) });
  function entry(actor: string, card: ServerCard, role: ToolRole, tool: Pick<StoredTool, 'name' | 'wire' | 'access' | 'unusable'>): ExternalPermission {
    const { revision, path, digest } = card;
    const name = toolAlias(card.name, tool.name);
    const domain = card.transport === 'http' ? new URL(card.target).origin : 'stdio/' + card.name;
    const domainPolicy = db.toolActions.policy(actor, domain) ?? 'allow';
    // A tool that says it changes something always waits for the person. One that says nothing waits until they decide otherwise.
    const requiresReview = tool.access === 'write';
    const chosen = db.toolActions.policy(actor, rightOf(card, role, tool)) ?? (tool.access === 'read' ? 'allow' : 'ask');
    const selected = requiresReview && chosen === 'allow' ? 'ask' : chosen;
    const denied = role === 'assistant' || (role === 'chat' && !!(card.projects.length || card.workflows.length)) ||
      domainPolicy === 'deny' || !card.roles.includes(role) || tool.unusable || selected === 'deny';
    return { path, revision, digest, role, tool: tool.name, name, domain, selected, domainPolicy, requiresReview,
      effective: denied ? 'deny' : domainPolicy === 'ask' || selected === 'ask' ? 'ask' : 'allow' };
  }
  function matrix(actor: string) {
    const entries = servers.active(actor).flatMap(({ card, tools }) => card.roles.flatMap(role => tools.map(tool => entry(actor, card, role, tool))));
    return toolMatrix.parse({ epoch: db.access.epoch(), entries: entries.slice(0, maxToolRights) });
  }
  function change({ generation, epoch, path, revision, digest, change }: EditServerRights) {
    const actor = user(generation);
    const rows = matrix(actor).entries.filter(row => row.path === path && row.revision === revision && row.digest === digest);
    if (!rows.length) throw new ToolRefusal('denied');
    if (change.kind === 'domain') db.toolActions.set(actor, epoch, rows[0]!.domain, change.policy);
    else {
      const named = new Set(change.tools), chosen = rows.filter(row => named.has(row.tool));
      if (new Set(chosen.map(row => row.tool)).size !== named.size || change.policy === 'allow' && chosen.some(row => row.requiresReview)) throw new ToolRefusal('denied');
      const { card, tools } = servers.active(actor).find(item => item.card.path === path)!;
      db.toolActions.setAll(actor, epoch, change.policy, chosen.map(row => rightOf(card, row.role, tools.find(tool => tool.name === row.tool)!)));
    }
    permissionsChanged();
    calls.refresh();
    return matrix(actor);
  }

  // Role, project, workflow and origin come only from the bound session and
  // the actual running revision. A model may supply operation arguments only.
  function step(subject: ToolSubject) {
    if (subject.role === 'chat' && !subject.runId && !subject.workflowId) return;
    const { graph, node } = authorizedStep(home, db, subject);
    // A process that reads letters has no servers (S8-11).
    return { project: graph.project, servers: node.parameters.servers ?? [], closed: !!mailSource(graph) };
  }

  type Active = ReturnType<McpServers['active']>[number];
  function selected(items: Active[], project?: string) {
    const overrides = new Set(items.flatMap(({ card }) => card.origin.kind === 'repo' && card.origin.key === project ? [card.name] : []));
    return items.filter(({ card }) => card.origin.kind === 'repo' ? card.origin.key === project : !overrides.has(card.name));
  }
  const policy = (subject: ToolSubject, card: ServerCard, tool: StoredTool) => current(subject) ? access(subject, card, tool) : 'deny';
  function access(subject: ToolSubject, card: ServerCard, tool: StoredTool) {
    const actor = subject.account;
    if (!actor || actor !== owner()) return 'deny';
    const active = step(subject), id = active?.project;
    // S8-06: a process has no server by itself. Its step names the ones it works with; in the training build a profile may as well.
    if (active ? active.closed || !active.servers.includes(card.name) && !options.permits?.(subject, card) : subject.profileSlot) return 'deny';
    const offer = servers.offered(actor, card, tool.wire);
    if (offer?.tool.name !== tool.name || offer.tool.access !== tool.access || !selected(servers.active(actor), id).some(item => item.card.path === card.path)) return 'deny';
    if ((card.projects.length && (!id || !card.projects.includes(id))) ||
      (card.workflows.length && (!subject.workflowId || !card.workflows.includes(subject.workflowId)))) return 'deny';
    return entry(actor, card, subject.role, tool).effective;
  }

  /** The tool as an operation of this caller. Its right is `allowed`, asked again right before the call leaves. */
  function operation(subject: ToolSubject, card: ServerCard, tool: StoredTool, allowed: () => ToolPolicy, short = false) {
    const verify = (context: ToolContext) => { if (!isDeepStrictEqual(context.subject, subject) || allowed() !== context.decision) throw new ToolRefusal('denied'); };
    const run = async (args: Record<string, unknown>, context: ToolContext) => {
      verify(context);
      const sent = structuredClone(args);
      const check = () => {
        context.check();
        if (allowed() !== context.decision || !isDeepStrictEqual(sent, args) || redactor.containsSecret(JSON.stringify(sent))) throw new ToolRefusal('cancelled');
      };
      check();
      return servers.call(subject.account!, card, tool, sent, { signal: context.signal, check });
    };
    const about = 'Сервер «' + card.title + '». ' + (tool.about || tool.title || tool.wire);
    return { verify, bound: {
      description: { name: toolAlias(card.name, tool.name), description: about.slice(0, short ? 200 : 1024),
        inputSchema: (short ? toolSchema(tool.schema, redactor.containsSecret, [0]) : tool.schema) ?? { type: 'object' } },
      policy: allowed, parse: readArguments, run,
    } satisfies ExternalOperation };
  }

  function operations(subject: ToolSubject): ExternalOperation[] {
    const actor = subject.account;
    const live = db.runs.mode !== 'replay';
    // A chat about processes has tools of its own.
    if (!actor || !current(subject) || actor !== owner() || subject.role === 'assistant' ||
        (live && subject.role === 'chat' && !subject.area)) return [];
    const found = selected(servers.active(actor), step(subject)?.project).flatMap(({ card, tools }) =>
      tools.filter(tool => !tool.unusable).map((tool, rank) => ({ card, tool, rank })))
      .filter(({ card, tool }) => policy(subject, card, tool) !== 'deny');
    // A server with hundreds of tools leaves room for the others.
    if (found.length > externalLimit) found.sort((a, b) => a.rank - b.rank).splice(externalLimit);
    const short = found.reduce((size, { tool }) => size + tool.about.length + JSON.stringify(tool.schema).length, 0) > maxCatalog;
    return found.map(({ card, tool }) => {
      const { verify, bound } = operation(subject, card, tool, () => policy(subject, card, tool), short);
      return { ...bound, ask(args: Record<string, unknown>, context: ToolContext) { verify(context); context.check(); return calls.ask(subject, card, tool, args, step(subject)?.project); } };
    });
  }
  /**
   * What an observation may call by the clock (S8-10), while no turn runs: only a tool whose server says that it reads, and only
   * with the right «Разрешить». A tool that says nothing may change something every time it is called, even when the person allowed it.
   */
  function scheduled(subject: ToolSubject): ScheduledOperation[] {
    const actor = subject.account;
    if (!actor || actor !== owner() || subject.role !== 'chat' || subject.runId || subject.workflowId || subject.profileSlot || !options.ready()) return [];
    return selected(servers.active(actor)).flatMap(({ card, tools }) => tools.flatMap(tool => {
      const allowed = () => options.ready() && tool.access === 'read' && access(subject, card, tool) === 'allow' ? 'allow' : 'deny';
      return tool.unusable || allowed() === 'deny' ? [] : [{ ...operation(subject, card, tool, allowed).bound, label: card.title + ' · ' + tool.name }];
    }));
  }
  const handlers: Handlers = {
    'mcp.permissions': ({ generation }) => matrix(user(generation)),
    'mcp.setPermission': change,
    'inbox.tools': ({ generation }) => {
      const actor = user(generation);
      calls.refresh();
      return calls.list(actor);
    },
    'inbox.decideTool': calls.decide,
  };
  function declarations(actor: string) {
    if (actor !== owner()) throw new ToolRefusal('denied');
    return servers.known(actor).flatMap(({ card, tools }) => card.roles.flatMap(role => tools.map(tool => {
      const { name, domain: endpoint } = entry(actor, card, role, tool);
      return { origin: card.origin, endpoint, name, role, wire: tool.wire, path: card.path, digest: card.digest, revision: card.revision };
    })));
  }
  function policies(actor: string) {
    // Restrictions survive switching a server off. Never infer a grant or transfer a
    // trust decision. Only account-bound, declared operations are projected.
    return declarations(actor).flatMap(({ origin, endpoint, name, role, path, wire }) => {
      const policy = db.toolActions.policy(actor, { name, role, path, wire });
      const domain = db.toolActions.policy(actor, endpoint);
      const restrictive = policy && policy !== 'allow' ? { policy } : {};
      const limit = domain && domain !== 'allow' ? { domain } : {};
      if (!restrictive.policy && !limit.domain) return [];
      return [{ origin, endpoint, name, role, ...restrictive, ...limit }];
    });
  }

  return { handlers, operations, scheduled, policies, declarations, refresh: calls.refresh,
    /** The person removed the session: nobody is left to hear about its cards. */
    forget: (conversation: string) => calls.drop(subject => subject.conversation === conversation),
    /** The calls of a run that wait for the person or the server, and the end of that run. */
    waiting: (runId: string) => calls.waiting(subject => subject.runId === runId),
    endRun: (runId: string) => calls.drop(subject => subject.runId === runId),
    /** Another person signed in, or the application closes. */
    reset: () => calls.drop() };
}
export type ExternalTools = ReturnType<typeof externalTools>;
