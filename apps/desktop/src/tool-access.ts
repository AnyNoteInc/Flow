import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { correctRecipient, trainingRecord, manifests, parseOperation, ToolRefusal, type ExternalOperation, type ToolContext } from '@flow/mcp';
import {
  toolAlias, toolMatrix, toolReview, type EditExternalPermission, type ExternalPermission,
  type ServerCard, type ToolCard, type ToolChoice, type ToolRole, type ToolSubject,
} from '@flow/shared';
import type { Handlers } from './gateway';
import type { ServerTrust } from './server-trust';
import { authorizedStep } from './agent-scope';

type Waiting = { user: string; card: ToolCard; check(): void; finish(decision: 'approve' | 'reject' | 'expire'): boolean };
interface Options {
  home: string; db: Storage; servers: ServerTrust; redactor: Redactor;
  owner: (generation?: number) => string | undefined;
  current: (subject: ToolSubject) => boolean;
  permits?: (subject: ToolSubject, card: ServerCard) => boolean;
  reviewed: (entry: { id: string; threadId: string; runId?: string; role: ToolRole },
    status: 'approved' | 'rejected' | 'expired') => void;
  changed: () => void;
  permissionsChanged: () => void;
  now?: () => number;
}

export function externalTools(options: Options) {
  const { home, db, servers, owner, redactor, current, changed, permissionsChanged } = options;
  const now = options.now ?? Date.now;
  const reviews = new Map<string, Waiting>();
  for (const item of db.toolActions.recover()) options.reviewed(item, 'expired');

  function user(generation: number) {
    const value = owner(generation);
    if (!value || db.runs.mode !== 'replay') throw new ToolRefusal('denied');
    return value;
  }
  function entry(actor: string, card: ServerCard, role: ToolRole, tool: string): ExternalPermission {
    const { server, revision, path, digest } = card;
    const name = toolAlias(server.name, tool);
    const domain = server.transport === 'https' ? new URL(server.target).origin : 'stdio/' + server.target;
    const domainPolicy = db.toolActions.policy(actor, domain) ?? 'allow';
    const requiresReview = server.ask.includes(tool) || tool !== 'search';
    const policy = db.toolActions.policy(actor, name, role, path);
    const selected = requiresReview && policy !== 'deny' ? 'ask' : policy ?? 'allow';
    const denied = role === 'assistant' || (role === 'chat' && !!(server.projects.length || server.workflows.length)) ||
      domainPolicy === 'deny' || !server.roles.includes(role) || !card.tools.includes(tool) || selected === 'deny';
    return { path, revision, digest, role, tool, name, domain, selected, domainPolicy, requiresReview,
      exampleTarget: trainingRecord(server).id,
      effective: denied ? 'deny' : requiresReview || domainPolicy === 'ask' || selected === 'ask' ? 'ask' : 'allow' };
  }
  function matrix(actor: string) {
    const entries = servers.scan(actor).items.filter(card => card.status === 'approved').flatMap(card =>
      [...new Set(card.server.roles)].flatMap(role => card.tools.map(tool => entry(actor, card, role, tool))));
    return toolMatrix.parse({ epoch: db.access.epoch(), entries });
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
    if (subject.role === 'chat' && !subject.area && !subject.runId && !subject.workflowId) return;
    return authorizedStep(home, db, subject).graph.project;
  }

  function selected(cards: ServerCard[], project?: string) {
    const overrides = new Set(cards.filter(card => card.server.origin.kind === 'repo' &&
      card.server.origin.key === project).map(card => card.server.name));
    return cards.filter(card => card.server.origin.kind === 'repo' ?
      card.server.origin.key === project : !overrides.has(card.server.name));
  }
  function policy(subject: ToolSubject, card: ServerCard, name: string) {
    const actor = subject.account;
    if (!actor || db.runs.mode !== 'replay' || actor !== owner() || !current(subject)) return 'deny';
    const id = project(subject);
    if (options.permits && !options.permits(subject, card)) return 'deny';
    const currentCard = selected(servers.scan(actor).items, id).find(row => row.path === card.path);
    if (!currentCard || currentCard.status !== 'approved' || !isDeepStrictEqual(currentCard, card)) return 'deny';
    if ((card.server.projects.length && (!id || !card.server.projects.includes(id))) ||
      (card.server.workflows.length && (!subject.workflowId || !card.server.workflows.includes(subject.workflowId)))) return 'deny';
    return entry(actor, card, subject.role, name).effective;
  }

  function consent(subject: ToolSubject, card: ServerCard, tool: string, args: Record<string, unknown>, context: ToolContext) {
    const actor = subject.account!;
    const { threadId, role, runId, workflowId } = subject;
    const created = now();
    const expiration = created + 60_000;
    const review = toolReview.parse({
      id: randomUUID(), version: 1, createdAt: new Date(created).toISOString(), expiresAt: new Date(expiration).toISOString(),
      target: { path: card.path, revision: card.revision, digest: card.digest, tool, name: toolAlias(card.server.name, tool), role },
      endpoint: card.server.target, args: card.server.args, threadId, runId, workflow: workflowId, project: project(subject),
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
    if (!subject.account || subject.area || !current(subject) || subject.account !== owner()) return [];
    const actor = subject.account;
    return selected(servers.scan(actor).items, project(subject)).filter(item => item.status === 'approved').flatMap(card =>
      card.tools.map(tool => {
        const info = manifests.find(item => item.name === tool)!;
        const allowed = () => policy(subject, card, tool);
        const invoke = async (args: Record<string, unknown>, context: ToolContext) => {
          const action = parseOperation(tool, args);
          if (!correctRecipient(card.server, action) || !isDeepStrictEqual(context.subject, subject) ||
              allowed() !== context.decision) throw new ToolRefusal('denied');
          const permitted = context.decision === 'ask' ? await consent(subject, card, tool, action.arguments, context) : context.check;
          permitted();
          return servers.invoke(actor, card, action, context.signal, () => {
            permitted();
            if (allowed() !== context.decision || !isDeepStrictEqual(action.arguments, args) ||
                redactor.containsSecret(JSON.stringify(action))) throw new ToolRefusal('cancelled');
          });
        };
        return { description: { ...info, name: toolAlias(card.server.name, tool) },
          policy: allowed, parse: args => parseOperation(tool, args).arguments, run: invoke, ask: invoke };
      }));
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
    return servers.scan(actor).items.filter(card => card.status !== 'unsupported').flatMap(card =>
      [...new Set(card.server.roles)].flatMap(role => card.tools.map(tool => {
        const { name, domain: endpoint } = entry(actor, card, role, tool);
        return { origin: card.server.origin, endpoint, name, role, path: card.path, digest: card.digest, revision: card.revision };
      })));
  }
  function policies(actor: string) {
    // Restrictions survive revocation. Never infer a grant or transfer a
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
