import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { ToolRefusal, type ExternalOperation, type ToolContext } from '@flow/mcp';
import {
  externalLimit, maxToolRights, toolAlias, toolMatrix, toolReview, type EditExternalPermission, type ExternalPermission,
  type ServerCard, type ToolCard, type ToolChoice, type ToolRole, type ToolSubject,
} from '@flow/shared';
import type { Handlers } from './gateway';
import type { McpServers } from './mcp-servers';
import { readArguments } from './mcp-reads';
import { toolSchema, type StoredTool } from './server-tools';
import { authorizedStep } from './agent-scope';

type Waiting = { user: string; card: ToolCard; check(): void; finish(decision: 'approve' | 'reject' | 'expire'): boolean };
interface Options {
  home: string; db: Storage; servers: Pick<McpServers, 'known' | 'active' | 'offered' | 'call'>; redactor: Redactor;
  owner: (generation?: number) => string | undefined;
  current: (subject: ToolSubject) => boolean;
  /** The team stand: a step gets the servers of its profile only. */
  permits?: (subject: ToolSubject, card: ServerCard) => boolean;
  reviewed: (entry: { id: string; threadId: string; runId?: string; role: ToolRole },
    status: 'approved' | 'rejected' | 'expired') => void;
  changed: () => void;
  permissionsChanged: () => void;
  now?: () => number;
}

/** What the servers of one turn may add to the context of the model before their texts are shortened. */
const maxCatalog = 200 * 1024;

export function externalTools(options: Options) {
  const { home, db, servers, owner, redactor, current, changed, permissionsChanged } = options;
  const now = options.now ?? Date.now;
  const reviews = new Map<string, Waiting>();
  for (const item of db.toolActions.recover()) options.reviewed(item, 'expired');

  function user(generation: number) {
    const value = owner(generation);
    if (!value) throw new ToolRefusal('denied');
    return value;
  }
  function entry(actor: string, card: ServerCard, role: ToolRole, tool: Pick<StoredTool, 'name' | 'access' | 'unusable'>): ExternalPermission {
    const { revision, path, digest } = card;
    const name = toolAlias(card.name, tool.name);
    const domain = card.transport === 'http' ? new URL(card.target).origin : 'stdio/' + card.name;
    const domainPolicy = db.toolActions.policy(actor, domain) ?? 'allow';
    // A tool that says it changes something always waits for the person. One that says nothing waits until they decide otherwise.
    const requiresReview = tool.access === 'write';
    const chosen = db.toolActions.policy(actor, name, role, path) ?? (tool.access === 'read' ? 'allow' : 'ask');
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
  function change(input: EditExternalPermission) {
    const actor = user(input.generation);
    const item = matrix(actor).entries.find(row => row.role === input.role && row.digest === input.digest &&
      row.path === input.path && row.revision === input.revision && row.tool === input.tool && row.name === input.name);
    if (!item) throw new ToolRefusal('denied');
    if (input.change.kind === 'domain') db.toolActions.set(actor, input.epoch, item.domain, input.change.policy);
    else {
      if (input.change.policy === 'allow' && item.requiresReview) throw new ToolRefusal('denied');
      db.toolActions.set(actor, input.epoch, item.name, input.change.policy, item.role, item.path);
    }
    permissionsChanged();
    refresh();
    return matrix(actor);
  }

  // Role, project, workflow and origin come only from the bound session and
  // the actual running revision. A model may supply operation arguments only.
  function project(subject: ToolSubject) {
    if (subject.role === 'chat' && !subject.runId && !subject.workflowId) return;
    return authorizedStep(home, db, subject).graph.project;
  }

  type Active = ReturnType<McpServers['active']>[number];
  function selected(items: Active[], project?: string) {
    const overrides = new Set(items.flatMap(({ card }) => card.origin.kind === 'repo' && card.origin.key === project ? [card.name] : []));
    return items.filter(({ card }) => card.origin.kind === 'repo' ? card.origin.key === project : !overrides.has(card.name));
  }
  function policy(subject: ToolSubject, card: ServerCard, tool: StoredTool) {
    const actor = subject.account;
    if (!actor || actor !== owner() || !current(subject)) return 'deny';
    const id = project(subject);
    if (options.permits ? !options.permits(subject, card) : subject.profileSlot) return 'deny';
    const offer = servers.offered(actor, card, tool.wire);
    if (offer?.tool.name !== tool.name || offer.tool.access !== tool.access || !selected(servers.active(actor), id).some(item => item.card.path === card.path)) return 'deny';
    if ((card.projects.length && (!id || !card.projects.includes(id))) ||
      (card.workflows.length && (!subject.workflowId || !card.workflows.includes(subject.workflowId)))) return 'deny';
    return entry(actor, card, subject.role, tool).effective;
  }

  function consent(subject: ToolSubject, card: ServerCard, tool: StoredTool, args: Record<string, unknown>, context: ToolContext) {
    const actor = subject.account!;
    const { threadId, role, runId, workflowId } = subject;
    const created = now();
    const expiration = created + 60_000;
    const review = toolReview.parse({
      id: randomUUID(), version: 1, createdAt: new Date(created).toISOString(), expiresAt: new Date(expiration).toISOString(),
      target: { path: card.path, revision: card.revision, digest: card.digest, tool: tool.name, name: toolAlias(card.name, tool.name), role },
      endpoint: card.target, threadId, runId, workflow: workflowId, project: project(subject),
      input: args, epoch: db.access.epoch(),
    });
    const check = () => {
      context.check();
      if (now() >= expiration || now() < created || db.access.epoch() !== review.epoch || context.signal.aborted ||
          redactor.containsSecret(JSON.stringify(review)) || !isDeepStrictEqual(args, review.input) ||
          policy(subject, card, tool) !== 'ask') throw new ToolRefusal('cancelled');
    };
    check();
    if (reviews.size >= 80) throw new ToolRefusal('denied');
    const visible = db.toolActions.create(actor, review);
    return new Promise<() => void>((resolve, reject) => {
      const expire = () => finish('expire');
      const timer = setTimeout(expire, expiration - created);
      function finish(choice: 'approve' | 'reject' | 'expire') {
        if (!reviews.delete(review.id)) return false;
        clearTimeout(timer);
        context.signal.removeEventListener('abort', expire);
        try {
          db.toolActions.decide(actor, visible, choice);
          options.reviewed({ id: review.id, threadId, runId, role },
            choice === 'approve' ? 'approved' : choice === 'reject' ? 'rejected' : 'expired');
          if (choice === 'approve') resolve(check);
          else reject(new ToolRefusal(choice === 'reject' ? 'denied' : 'cancelled'));
        } catch {
          reject(new ToolRefusal('cancelled'));
          changed();
          return false;
        }
        changed();
        return true;
      }
      reviews.set(review.id, { user: actor, card: visible, finish, check });
      context.signal.addEventListener('abort', expire, { once: true });
      if (context.signal.aborted) expire();
      else changed();
    });
  }
  function operations(subject: ToolSubject): ExternalOperation[] {
    const actor = subject.account;
    const live = db.runs.mode !== 'replay';
    // The daily mail reads through its own closed way, and a chat about processes has tools of its own.
    if (!actor || !current(subject) || actor !== owner() || subject.role === 'assistant' ||
        (live && (subject.role === 'chat' ? !subject.area : subject.workflowId === 'daily-mail'))) return [];
    const found = selected(servers.active(actor), project(subject)).flatMap(({ card, tools }) =>
      tools.filter(tool => !tool.unusable).map((tool, rank) => ({ card, tool, rank })))
      .filter(({ card, tool }) => policy(subject, card, tool) !== 'deny');
    // A server with hundreds of tools leaves room for the others.
    if (found.length > externalLimit) found.sort((a, b) => a.rank - b.rank).splice(externalLimit);
    const short = found.reduce((size, { tool }) => size + tool.about.length + JSON.stringify(tool.schema).length, 0) > maxCatalog;
    return found.map(({ card, tool }) => {
      const allowed = () => policy(subject, card, tool);
      const invoke = async (args: Record<string, unknown>, context: ToolContext) => {
        if (!isDeepStrictEqual(context.subject, subject) || allowed() !== context.decision) throw new ToolRefusal('denied');
        const permitted = context.decision === 'ask' ? await consent(subject, card, tool, structuredClone(args), context) : context.check;
        const sent = structuredClone(args);
        const check = () => {
          permitted();
          if (allowed() !== context.decision || !isDeepStrictEqual(sent, args) || redactor.containsSecret(JSON.stringify(sent))) throw new ToolRefusal('cancelled');
        };
        check();
        return servers.call(actor, card, tool, sent, { signal: context.signal, check });
      };
      const about = 'Сервер «' + card.title + '». ' + (tool.about || tool.title || tool.wire);
      return {
        description: { name: toolAlias(card.name, tool.name), description: about.slice(0, short ? 200 : 1024),
          inputSchema: (short ? toolSchema(tool.schema, redactor.containsSecret, [0]) : tool.schema) ?? { type: 'object' } },
        policy: allowed, parse: readArguments, run: invoke,
        // S8-06: a live call never waits for a person inside the call.
        ...(!live && { ask: invoke }),
      };
    });
  }
  function refresh() {
    for (const item of reviews.values()) {
      try { item.check(); } catch { item.finish('expire'); }
    }
  }
  function decide(input: ToolChoice) {
    const waiting = reviews.get(input.id);
    if (!waiting || waiting.user !== user(input.generation) || waiting.card.digest !== input.digest ||
        waiting.card.version !== input.version) throw new Error('Stale tool decision');
    try { waiting.check(); }
    catch (error) { waiting.finish('expire'); throw error; }
    if (!waiting.finish(input.decision)) throw new Error('Decision not saved');
    return null;
  }
  const handlers: Handlers = {
    'mcp.permissions': ({ generation }) => matrix(user(generation)),
    'mcp.setPermission': change,
    'inbox.tools': ({ generation }) => {
      const actor = user(generation);
      refresh();
      return [...reviews.values()].filter(item => item.user === actor).map(item => structuredClone(item.card));
    },
    'inbox.decideTool': decide,
  };
  function declarations(actor: string) {
    if (actor !== owner()) throw new ToolRefusal('denied');
    return servers.known(actor).flatMap(({ card, tools }) => card.roles.flatMap(role => tools.map(tool => {
      const { name, domain: endpoint } = entry(actor, card, role, tool);
      return { origin: card.origin, endpoint, name, role, path: card.path, digest: card.digest, revision: card.revision };
    })));
  }
  function policies(actor: string) {
    // Restrictions survive switching a server off. Never infer a grant or transfer a
    // trust decision. Only account-bound, declared operations are projected.
    return declarations(actor).flatMap(({ origin, endpoint, name, role, path }) => {
      const policy = db.toolActions.policy(actor, name, role, path);
      const domain = db.toolActions.policy(actor, endpoint);
      const restrictive = policy && policy !== 'allow' ? { policy } : {};
      const limit = domain && domain !== 'allow' ? { domain } : {};
      if (!restrictive.policy && !limit.domain) return [];
      return [{ origin, endpoint, name, role, ...restrictive, ...limit }];
    });
  }

  return { handlers, operations, policies, declarations, refresh, close() { for (const item of reviews.values()) item.finish('expire'); } };
}
export type ExternalTools = ReturnType<typeof externalTools>;
