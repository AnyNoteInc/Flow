import { firstDate } from './schedules';
import { randomUUID } from 'node:crypto';
import {
  n8nEngine, type InstalledWorkflow, type N8nApi, type RunQueue, type RunAdmission,
} from '@flow/engine';
import type { Storage } from '@flow/db';
import {
  readsMailbox, sameRevision, teamProtocolVersion, teamPublicationResult, type AppliedVersion, type GraphRevision, type ProcessEvent, type PublicationCard,
  type TeamPublication, type TeamPublicationResult, type WorkflowBlock, type WorkflowDocument, type WorkflowDeployment, type WorkflowSummary,
} from '@flow/shared';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowTests } from './workflow-tests';

class InvalidApproval extends Error {
  constructor(readonly reason: WorkflowBlock) { super(reason); }
}
const equal = (a: AppliedVersion | null, b: AppliedVersion | null) => sameRevision(a, b) && a?.status === b?.status;
const outcome = { publish: 'active', unpublish: 'inactive', archive: 'archived' } as const;
type Engine = Pick<N8nApi, 'request' | 'resume' | 'port' | 'webhook'>;
/**
 * Sends an approved team copy to the team core (S5-06). The transport and the server
 * subscription come with the team settings in S5-09; without them team workflows stay offline.
 */
export interface TeamPublisher {
  publish(input: TeamPublication): Promise<TeamPublicationResult>;
  /** The copy the server last applied for this user, or null when it holds none. */
  current(workflowId: string): Promise<{ version: GraphRevision; status: 'active' | 'inactive' } | null>;
}

// S6-14: a process's Codex memory switch, as the audit records it when a
// publication applies. A new process starts with memory on.
export function memorySwitch(before: Pick<WorkflowDocument, 'memory'> | undefined, after: Pick<WorkflowDocument, 'memory'>) {
  const on = after.memory !== false;
  return on === (before?.memory !== false) ? undefined : on ? 'memory.process.on' as const : 'memory.process.off' as const;
}

export function workflowDeployments(db: Storage, catalog: WorkflowCatalog, tests: Pick<WorkflowTests, 'validate' | 'checked'>,
  queue: Pick<RunQueue, 'attach' | 'detach' | 'enqueue'>, notify: (item: WorkflowSummary, state: WorkflowDeployment) => void,
  grant?:(graph:WorkflowDocument)=>string, team?: () => TeamPublisher | undefined,
  mailReady?: (card: PublicationCard) => boolean) {
  const registry = db.publications;
  const uncertain = new Map<string, InstalledWorkflow>();
  const connections = new Map<string, InstalledWorkflow>();
  const progress = new Map<string, WorkflowDeployment>();
  const refused = new Map<string, WorkflowBlock>();
  const tasks = new Map<string, Promise<void>>();
  let engine: Engine | undefined;
  let closed = false;

  function state(id: string): WorkflowDeployment {
    if (!engine) return 'offline';
    const phase = progress.get(id);
    if (phase === 'ready' && obstacle(id)) return 'blocked';
    return phase ?? 'inactive';
  }
  /** Why a running version may not start now. Read again every time: a switch turned back on opens the process. */
  function obstacle(id: string): WorkflowBlock | undefined {
    const card = connections.has(id) && engine && registry.latest(id)?.card;
    if (!card) return 'decision';
    try {
      const current = check(engine!, card);
      if (readsMailbox(card.content) && !mailReady?.(card)) return 'unavailable';
      return current.completed && current.indexed && current.desired && current.goal.status === 'active' ? undefined : 'decision';
    } catch (error) { return error instanceof InvalidApproval ? error.reason : 'file'; }
  }
  /** What the person has to do about a process that does not start. */
  function blocked(id: string): WorkflowBlock | undefined {
    const phase = engine && progress.get(id);
    return phase === 'blocked' ? refused.get(id) ?? 'decision' : phase === 'ready' ? obstacle(id) : undefined;
  }
  function summary(id: string) {
    const result = catalog.summary(id);
    if (result.state !== 'invalid') {
      const current = state(id);
      if (current === 'applying') result.state = 'loading';
      else if (current === 'failed' || current === 'blocked') {
        result.state = 'unavailable';
        if (current === 'blocked') result.blocked = blocked(id);
      }
      else if (current !== 'ready') result.state = 'offline';
    }
    return result;
  }
  function update(id: string, status: WorkflowDeployment) {
    progress.set(id, status);
    notify(summary(id), status);
  }
  function check(client: Engine, receipt: PublicationCard) {
    if (closed || engine !== client) throw new Error('Disconnected');
    const { content } = receipt;
    const { workflowId: id, version, previous, report, action } = content;
    const latest = registry.latest(id);
    if (!latest || latest.card.id !== receipt.id || latest.card.digest !== receipt.digest || latest.stage === 'blocked')
      throw new InvalidApproval('decision');
    const graph = catalog.version(id, version.revision);
    if (!sameRevision(graph, version)) throw new InvalidApproval('decision');
    // A team decision holds only for the server it named: after enrolling elsewhere it needs a new one (S5-14).
    if ((graph.graph.deployment === 'team' || content.server) && (!content.server || content.server !== db.team.get().device?.server))
      throw new InvalidApproval('decision');
    const applied = db.graphs.applied(id);
    const goal = { ...version, status: outcome[action] };
    const completed = latest.stage === 'applied';
    const indexed = equal(applied, goal);
    if (!indexed && !equal(applied, previous)) throw new InvalidApproval('decision');
    if (action === 'publish') {
      const validation = tests.validate(graph.graph);
      if (!validation.ok) throw new InvalidApproval(validation.reason === 'forbidden' ? 'decision' : 'unavailable');
      if (validation.fixture !== report?.fixture) throw new InvalidApproval('check');
      if (registry.rights(id, version.revision) !== latest.rights) throw new InvalidApproval('rights');
    }
    if ((!completed || !indexed) && content.bindings && content.bindings !== registry.bindings(id)) throw new InvalidApproval('decision');
    if (!completed || !indexed) {
      if (action==='publish' && graph.graph.trigger.kind==='message') {
        let current:string|undefined;
        try { current=grant?.(graph.graph); } catch { throw new InvalidApproval('unavailable'); }
        if (!current || content.commGrant!==current) throw new InvalidApproval('rights');
      }
      const record = catalog.get(id);
      if (registry.rights(id, version.revision) !== latest.rights) throw new InvalidApproval('rights');
      // The version that already runs was approved again as it is: neither its draft nor a newer check matters.
      const again = action === 'publish' && !content.draft && sameRevision(version, previous);
      if (record.damagedDraft || (!again && !sameRevision(record.draft, content.draft))) throw new InvalidApproval('draft');
      if (!again && JSON.stringify(tests.checked({ id, version })) !== JSON.stringify(report)) throw new InvalidApproval('check');
    }
    const file = catalog.files.read(id, false);
    const desired = file?.digest === version.digest;
    if (!desired && (completed || latest.stage !== 'approved' || action !== 'publish' || file?.digest !== previous?.digest))
      throw new InvalidApproval('file');
    return { graph, completed, indexed, goal, file, desired };
  }

  function undoPending(card: PublicationCard) {
    const { workflowId: id, previous, action, version } = card.content;
    const current = registry.latest(id);
    if (current?.card.id !== card.id || current.stage === 'applied' || !equal(db.graphs.applied(id), previous)) return;
    if (action === 'publish') {
      const existing = catalog.files.read(id, false);
      if (existing?.hash === version.digest && previous?.digest !== existing.digest) {
        if (previous) {
          const original = catalog.version(id, previous.revision);
          if (!sameRevision(original, previous)) throw new Error('Invalid previous version');
          catalog.files.write(original.graph, false, existing.hash);
        } else catalog.files.retract(id, existing.hash);
      }
    }
    registry.checkpoint(card.id, 'blocked');
  }

  // An HTTP timeout does not prove the child stopped activating the copy.
  // Until that exact copy is observed active, do not create another trigger in
  // this generation. A restart replaces the child before connect is called again.
  async function retire(client: Engine, id: string) {
    const target = n8nEngine(client);
    const previous = uncertain.get(id);
    if (previous) {
      if (!await target.active(previous.id)) throw new Error('Activation still unconfirmed');
      await target.activate(previous.id, false);
      uncertain.delete(id);
    }
    await target.clear(id);
  }

  async function sendToTeam(publisher: TeamPublisher, card: PublicationCard, version: ReturnType<WorkflowCatalog['version']>,
    action: 'publish' | 'unpublish') {
    const id = version.graph.id;
    // `previous` is what the server itself confirmed, not the local index: they differ
    // after a detour through solo or a failed attempt.
    const current = await publisher.current(id);
    const result = teamPublicationResult.parse(await publisher.publish({
      protocol: teamProtocolVersion, card: { id: card.id, digest: card.digest }, action, version,
      previous: current ? current.version : null,
    }));
    if (result.workflowId !== id || !sameRevision(result.version, version) || result.status !== (action === 'publish' ? 'active' : 'inactive'))
      throw new Error('Unexpected team server answer');
  }

  async function deploy(client: Engine, id: string) {
    const latest = registry.latest(id);
    if (!latest) throw new Error('Decision required');
    const { card } = latest;
    const active = connections.get(id);
    if (active) queue.detach(client, active);
    connections.delete(id);
    update(id, 'applying');
    let installed: InstalledWorkflow | undefined;
    try {
      const { graph, file, desired, completed, goal } = check(client, card);
      // Drop every older trigger before switching. A pending n8n execution keeps
      // its own workflow snapshot, including its private resume endpoint.
      await retire(client, id);
      check(client, card);
      const { previous } = card.content;
      // S6-14: switching a process's Codex memory takes effect with its
      // publication, and the switch is audited once, when it applies.
      const memoryChanged = () => {
        const action = memorySwitch(previous ? catalog.version(id, previous.revision).graph : undefined, graph.graph);
        if (!completed && action) db.trackProcessMemory(action, id);
      };
      const leavingTeam = graph.graph.deployment !== 'team' && !!previous &&
        catalog.version(id, previous.revision).graph.deployment === 'team';
      if (graph.graph.deployment === 'team' || leavingTeam) {
        const publisher = team?.();
        // Without the server neither a team copy nor a former team workflow may change state:
        // a solo start could run next to a copy still active on the server.
        if (!publisher) { update(id, 'offline'); return; }
        if (leavingTeam) {
          // Switch to solo: the server copy is withdrawn and confirmed before the sidecar starts.
          const current = await publisher.current(id);
          if (current?.status === 'active') {
            const copy = catalog.version(id, current.version.revision);
            if (!sameRevision(copy, current.version) || copy.graph.deployment !== 'team') throw new Error('Unknown server copy');
            await sendToTeam(publisher, card, copy, 'unpublish');
          }
          check(client, card);
        }
      }
      if (graph.graph.deployment === 'team') {
        // A team workflow never runs in the local sidecar. Its file stays the source of truth
        // here; the server gets the approved copy only after this inbox decision.
        const publisher = team!()!;
        if (!desired) catalog.files.write(graph.graph, false, file?.hash ?? null);
        if (!completed) registry.checkpoint(card.id, 'written');
        await sendToTeam(publisher, card, graph, goal.status === 'active' ? 'publish' : 'unpublish');
        // The server has applied the copy: from here the local record follows it and is not
        // rolled back by a later check, or the file and the server would disagree (rule 11).
        if (!completed) registry.checkpoint(card.id, 'confirmed');
        db.graphs.apply(id, card.content.version, goal.status);
        memoryChanged();
        registry.checkpoint(card.id, 'applied');
        // Its schedule fires on the server, not on this laptop.
        db.schedules.sync(card, null);
        update(id, 'inactive');
        return;
      }
      if (!desired) catalog.files.write(graph.graph, false, file?.hash ?? null);
      if (!completed) registry.checkpoint(card.id, 'written');
      if (goal.status === 'active') {
        check(client, card);
        installed = await n8nEngine(client).install(graph);
        if (!completed) registry.checkpoint(card.id, 'imported', installed.id);
        check(client, card);
        if (!completed) registry.checkpoint(card.id, 'activating', installed.id);
        uncertain.set(id, installed);
        await n8nEngine(client).activate(installed.id, true);
        uncertain.delete(id);
      }
      check(client, card);
      if (!completed) registry.checkpoint(card.id, 'confirmed', installed?.id);
      db.graphs.apply(id, card.content.version, goal.status);
      memoryChanged();
      const activated = registry.checkpoint(card.id, 'applied', installed?.id);
      db.schedules.sync(card, card.content.action === 'publish' ? firstDate(card.content.trigger, activated) : null);
      if (installed) {
        installed.canStart = () => engine === client && connections.get(id) === installed && !obstacle(id);
        queue.attach(client, installed);
        connections.set(id, installed);
      }
      update(id, installed ? 'ready' : 'inactive');
    } catch (error) {
      if (closed || client !== engine) return;
      if (installed) queue.detach(client, installed);
      connections.delete(id);
      await retire(client, id).catch(() => {});
      if (closed || client !== engine) return;
      if (error instanceof InvalidApproval) {
        undoPending(card);
        refused.set(id, error.reason);
        update(id, 'blocked');
      } else update(id, 'failed');
    }
  }

  function apply(id: string) {
    if (closed || !engine) return Promise.resolve();
    const client = engine;
    const existing = tasks.get(id);
    if (existing) return existing;
    const task = deploy(client, id).catch(() => {
      if (!closed && engine === client) update(id, 'failed');
    }).finally(() => { if (tasks.get(id) === task) tasks.delete(id); });
    tasks.set(id, task);
    return task;
  }

  function enqueue(id: string, version: GraphRevision, input?: ProcessEvent, priority = 0, origin?: RunAdmission) {
    const current = connections.get(id);
    const record = catalog.get(id);
    const latest = registry.latest(id);
    if (!current || !sameRevision(current.version, version) || !record.published || record.applied?.status !== 'active' ||
        !sameRevision(record.published, version) || state(id) !== 'ready' || tasks.has(id) ||
        latest?.stage !== 'applied' || latest.card.content.action !== 'publish' ||
        !sameRevision(latest.card.content.version, version)) throw new Error('Workflow unavailable');
    const graph = record.published.graph;
    // Only the scheduler can supply an event for a process that reads letters. A person starting
    // the published version directly supplies no input. Reject tools and rules.
    if (readsMailbox(latest.card.content) && input && (input.source !== 'schedule' || !origin?.canStart || origin.retryOf ||
        input.key !== 'schedule.' + latest.card.id + '.' + Date.parse(input.time))) throw new Error('Unexpected mail trigger');
    if (graph.trigger.kind === 'message' && (!origin?.sourceEventId || !origin.canStart ||
        input?.source !== graph.trigger.source || input.externalId !== origin.sourceEventId)) throw new Error('Source event required');
    if (input && input.project !== graph.project) throw new Error('Wrong scope');
    return queue.enqueue(id, input ?? {
      source: 'manual', key: randomUUID(), project: graph.project, title: graph.name, time: new Date().toISOString(),
    }, priority, version, origin);
  }
  function disconnect() {
    engine = undefined;
    progress.clear();
    refused.clear();
    connections.clear();
    uncertain.clear();
  }
  return {
    state, blocked, summary, apply, enqueue, disconnect,
    busy: (id: string) => tasks.has(id),
    async retry(id: string, restart: () => void) {
      if (closed || state(id) !== 'failed') throw new Error('Not retryable');
      await apply(id);
      if (uncertain.has(id)) {
        if (db.runs.active().length || tasks.size) throw new Error('Busy');
        restart();
      }
    },
    async connect(client: Engine) {
      await Promise.allSettled(tasks.values());
      if (closed) return;
      await n8nEngine(client).clear();
      engine = client;
      for (const id of registry.workflows()) {
        if (closed || engine !== client) return;
        await apply(id);
      }
      // S8-13: a reset removes the decisions and keeps the files. Such a process says that it needs a new one.
      const decided = new Set(registry.workflows());
      for (const id of new Set(db.graphs.ids())) if (!decided.has(id) && db.graphs.applied(id)?.status === 'active') update(id, 'blocked');
    },
    /** Access settings changed: a process they had stopped goes on when its approval fits them again. */
    async reconsider() {
      const client = engine;
      if (closed || !client) return;
      for (const id of registry.workflows()) {
        const latest = registry.latest(id);
        if (progress.get(id) !== 'blocked' || latest?.stage !== 'applied' || tasks.has(id)) continue;
        try { check(client, latest.card); } catch { continue; }
        await apply(id);
      }
    },
    /** The team server became reachable or the mode changed: apply team workflows waiting offline. */
    async teamChanged() {
      const client = engine;
      if (closed || !client) return;
      for (const id of registry.workflows()) {
        if (closed || engine !== client) return;
        if (progress.get(id) === 'offline' && !tasks.has(id)) await apply(id).catch(() => undefined);
      }
    },
    async close() {
      closed = true;
      disconnect();
      await Promise.allSettled(tasks.values());
    },
  };
}
export type WorkflowDeployments = ReturnType<typeof workflowDeployments>;
