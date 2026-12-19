import { firstDate } from './schedules';
import { randomUUID } from 'node:crypto';
import {
  clearVersionRoutes, importVersion, setVersionActive, versionActive, type InstalledWorkflow, type N8nApi, type RunQueue, type RunAdmission,
} from '@flow/engine';
import type { Storage } from '@flow/db';
import {
  sameRevision, type AppliedVersion, type GraphRevision, type ProcessEvent, type PublicationCard,
  type WorkflowDocument, type WorkflowDeployment, type WorkflowSummary,
} from '@flow/shared';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowTests } from './workflow-tests';

class InvalidApproval extends Error {}
const equal = (a: AppliedVersion | null, b: AppliedVersion | null) => sameRevision(a, b) && a?.status === b?.status;
const outcome = { publish: 'active', unpublish: 'inactive', archive: 'archived' } as const;
type Engine = Pick<N8nApi, 'request' | 'resume' | 'port' | 'webhook'>;

export function workflowDeployments(db: Storage, catalog: WorkflowCatalog, tests: Pick<WorkflowTests, 'validate' | 'checked'>,
  queue: Pick<RunQueue, 'attach' | 'detach' | 'enqueue'>, notify: (item: WorkflowSummary, state: WorkflowDeployment) => void,
  grant?:(graph:WorkflowDocument)=>string) {
  const registry = db.publications;
  const uncertain = new Map<string, InstalledWorkflow>();
  const connections = new Map<string, InstalledWorkflow>();
  const progress = new Map<string, WorkflowDeployment>();
  const tasks = new Map<string, Promise<void>>();
  let engine: Engine | undefined;
  let closed = false;

  function state(id: string): WorkflowDeployment {
    if (!engine) return 'offline';
    const phase = progress.get(id);
    if (phase === 'ready' && !connections.get(id)?.canStart?.()) return 'blocked';
    return phase ?? 'inactive';
  }
  function summary(id: string) {
    const result = catalog.summary(id);
    if (result.state !== 'invalid') {
      const current = state(id);
      if (current === 'applying') result.state = 'loading';
      else if (current === 'failed' || current === 'blocked') result.state = 'unavailable';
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
      throw new InvalidApproval();
    const graph = catalog.version(id, version.revision);
    if (!sameRevision(graph, version)) throw new InvalidApproval();
    const applied = db.graphs.applied(id);
    const goal = { ...version, status: outcome[action] };
    const completed = latest.stage === 'applied';
    const indexed = equal(applied, goal);
    if (!indexed && !equal(applied, previous)) throw new InvalidApproval();
    if (action === 'publish') {
      const validation = tests.validate(graph.graph);
      if (!validation.ok || validation.fixture !== report?.fixture || registry.rights(id) !== content.rights) throw new InvalidApproval();
    }
    if ((!completed || !indexed) && content.bindings && content.bindings !== registry.bindings(id)) throw new InvalidApproval();
    if (!completed || !indexed) {
      if (action==='publish' && graph.graph.trigger.kind==='message') {
        let current:string|undefined;
        try { current=grant?.(graph.graph); } catch { throw new InvalidApproval(); }
        if (!current || content.commGrant!==current) throw new InvalidApproval();
      }
      const record = catalog.get(id);
      if (record.damagedDraft || !sameRevision(record.draft, content.draft) || registry.rights(id) !== content.rights ||
          JSON.stringify(tests.checked({ id, version })) !== JSON.stringify(report)) throw new InvalidApproval();
    }
    const file = catalog.files.read(id, false);
    const desired = file?.digest === version.digest;
    if (!desired && (completed || latest.stage !== 'approved' || action !== 'publish' || file?.digest !== previous?.digest))
      throw new InvalidApproval();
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
    const previous = uncertain.get(id);
    if (previous) {
      if (!await versionActive(client, previous.id)) throw new Error('Activation still unconfirmed');
      await setVersionActive(client, previous.id, false);
      uncertain.delete(id);
    }
    await clearVersionRoutes(client, id);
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
      if (!desired) catalog.files.write(graph.graph, false, file?.hash ?? null);
      if (!completed) registry.checkpoint(card.id, 'written');
      if (goal.status === 'active') {
        check(client, card);
        installed = await importVersion(client, graph);
        if (!completed) registry.checkpoint(card.id, 'imported', installed.id);
        check(client, card);
        if (!completed) registry.checkpoint(card.id, 'activating', installed.id);
        uncertain.set(id, installed);
        await setVersionActive(client, installed.id, true);
        uncertain.delete(id);
      }
      check(client, card);
      if (!completed) registry.checkpoint(card.id, 'confirmed', installed?.id);
      db.graphs.apply(id, card.content.version, goal.status);
      const activated = registry.checkpoint(card.id, 'applied', installed?.id);
      db.schedules.sync(card, card.content.action === 'publish' ? firstDate(card.content.trigger, activated) : null);
      if (installed) {
        installed.canStart = () => {
          try {
            const current = check(client, card);
            return current.completed && current.indexed && current.desired && current.goal.status === 'active';
          } catch { return false; }
        };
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
    connections.clear();
    uncertain.clear();
  }
  return {
    state, summary, apply, enqueue, disconnect,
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
      await clearVersionRoutes(client);
      engine = client;
      for (const id of registry.workflows()) {
        if (closed || engine !== client) return;
        await apply(id);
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
