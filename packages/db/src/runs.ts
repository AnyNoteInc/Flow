import { overviewStore,visibleRun,type RunAccess } from './overview.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commChannel, sameRevision, graphRevision, graphStep, workflowKey, executionId, incomingEvent, runDetail, runId, runPriority, runStep, runSummary, workflowId,
  type ReplyOutcome, type GraphRevision, type ExecutionMode, type ProcessEvent, type RunStep, type RunSummary, type StepKind, type WorkflowId,
} from '@flow/shared';

export interface RunOrigin { id: string; retryOf?: string; sourceEventId?: string }
const allRuns = `SELECT r.id, r.retry_of AS retry, r.workflow_id AS workflowId, r.priority, r.status, r.graph_revision AS revision, r.graph_digest AS digest, e.payload AS event,
  r.started_at AS createdAt, r.dispatched_at AS startedAt, r.finished_at AS finishedAt
  FROM runtime.runs r INNER JOIN runtime.events e ON r.event_id = e.id AND r.mode = ?`;
const select = allRuns + ' AND r.history_pruned_at IS NULL';
const stepSelect = `SELECT id, run_id AS runId, node_id AS nodeId, kind, status, started_at AS startedAt,
  finished_at AS finishedAt, thread_id AS threadId, model, summary FROM runtime.steps`;
type RunRow = Omit<RunSummary, 'event' | 'createdAt' | 'startedAt' | 'finishedAt'> & {
  retry: string | null; revision: number | null; digest: string | null; event: string; createdAt: number; startedAt: number | null; finishedAt: number | null;
};
type StepRow = Omit<RunStep, 'startedAt' | 'finishedAt' | 'nodeId'> & { nodeId: string | null; startedAt: number; finishedAt: number | null };
/** What a step reports. `output` is the whole answer, `owner` the only account that may read it (S8-11). */
export type StepReport = Partial<Pick<RunStep, 'model' | 'threadId' | 'summary'>> & { output?: string; owner?: string };
type Binding = { executionId: string | null; workflow: string | null };
const date = (time: number | null) => time === null ? null : new Date(time).toISOString();
function parseRun(row: RunRow) {
  const { revision, digest, retry, ...rest } = row;
  return runSummary.parse({ ...rest, ...(retry && { retryOf: retry }), ...(revision !== null && { version: { revision, digest } }), event: JSON.parse(row.event), createdAt: date(row.createdAt),
    startedAt: date(row.startedAt), finishedAt: date(row.finishedAt) });
}
function parseStep(row: StepRow) {
  const { nodeId, ...rest } = row;
  return runStep.parse({ ...rest, ...(nodeId !== null && { nodeId }), startedAt: date(row.startedAt), finishedAt: date(row.finishedAt) });
}

export function createRunStore(db: Database.Database, mode: ExecutionMode) {
  const overview = overviewStore(db, mode);
  function get(id: string) {
    const row = db.prepare<[string, string], RunRow>(select + ' WHERE r.id=?').get(mode, runId.parse(id));
    if (!row) throw new Error('Unknown run');
    return parseRun(row);
  }
  function steps(id: string) {
    return db.prepare<[string], StepRow>(stepSelect + ' WHERE run_id=? ORDER BY rowid').all(id).map(parseStep);
  }
  function binding(id: string) {
    const row = db.prepare<[string, string], Binding>(`SELECT execution_id AS executionId, engine_workflow AS workflow
      FROM runtime.runs WHERE id=? AND mode=?`).get(id, mode);
    if (!row) throw new Error('Unknown run');
    return row;
  }
  function setStatus(id: string, from: string, to: 'queued' | 'running' | 'waiting', reply = false) {
    const result = db.prepare('UPDATE runtime.runs SET status=?,control_revision=control_revision+1 WHERE id=? AND status=? AND mode=?').run(to, id, from, mode);
    if (!result.changes) throw new Error('Unexpected run state');
    overview.transition(id, reply ? 'reply' : to);
  }
  function activeStep(id: string) {
    const row = db.prepare<[string, string], StepRow>(stepSelect + ` WHERE run_id=? AND status IN ('running','waiting')
      AND run_id IN (SELECT id FROM runtime.runs WHERE mode=?)`).get(id, mode);
    return row && parseStep(row);
  }
  function setStep(id: string, status: RunStep['status'], meta: StepReport = {}) {
    const row = db.prepare(`UPDATE runtime.steps SET status=?, finished_at=?, model=?, thread_id=?, summary=?
      WHERE id=? AND status IN ('running','waiting') AND run_id IN (SELECT id FROM runtime.runs WHERE mode=?)`)
      .run(status, status === 'waiting' ? null : Date.now(), meta.model ?? null, meta.threadId ?? null, meta.summary ?? null, id, mode);
    if (!row.changes) throw new Error('Unexpected step state');
    if (meta.output) db.prepare('INSERT INTO runtime.step_outputs(step_id,output,owner) VALUES (?,?,?)').run(id, meta.output, meta.owner ?? null);
    return parseStep(db.prepare<[string], StepRow>(stepSelect + ' WHERE id=?').get(id)!);
  }
  return {
    mode, get, binding, activeStep, overview: overview.summary, control: overview.control,
    // Keep immutable receipts, timing and deduplication identifiers. Never
    // turn deleted history into an actionable retry or a fresh delivery.
    prune(before: number) {
      return db.transaction(() => {
        const now = Date.now();
        const ids = db.prepare(`UPDATE runtime.runs SET history_pruned_at=? WHERE mode=? AND finished_at<?
          AND history_pruned_at IS NULL AND status IN ('completed','failed','cancelled','interrupted')
          AND NOT EXISTS (SELECT 1 FROM runtime.inbox_items WHERE run_id=runs.id AND status='pending')
          RETURNING id,event_id`).all(now, mode, before) as { id: string; event_id: string }[];
        if (!ids.length) return 0;
        const clear = db.prepare('UPDATE runtime.steps SET summary=NULL WHERE run_id=?');
        const drop = db.prepare('DELETE FROM runtime.step_outputs WHERE step_id IN (SELECT id FROM runtime.steps WHERE run_id=?)');
        const hide = db.prepare(`UPDATE runtime.events SET payload=json_set(payload,'$.title','История удалена') WHERE id=?`);
        for (const row of ids) { clear.run(row.id); drop.run(row.id); hide.run(row.event_id); }
        db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
          .run(now, 'system', 'retention.prune', mode, JSON.stringify([before, ids.length]));
        return ids.length;
      }).immediate();
    },
    find(id: string) {
      const row = db.prepare<[string, string], RunRow>(select + ' WHERE r.id=?').get(mode, runId.parse(id));
      return row && parseRun(row);
    },
    scheduled(workflow: string, key: string) {
      return !!db.prepare(`SELECT 1 FROM runtime.runs r INNER JOIN runtime.events e ON e.id=r.event_id
        WHERE r.workflow_id=? AND r.mode=? AND e.source='schedule' AND json_extract(e.payload,'$.key')=? LIMIT 1`)
        .get(workflowId.parse(workflow), mode, key);
    },
    recent({ workflowId: workflow, status, limit = 20 }: { workflowId?: string; status?: RunSummary['status']; limit?: number },scope?:RunAccess) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid run count');
      const rows = db.prepare<unknown[], RunRow>(
        select + ' WHERE (? IS NULL OR r.workflow_id=?) AND (? IS NULL OR r.status=?)' + (scope?visibleRun:'')+' ORDER BY r.rowid DESC LIMIT ?');
      return rows.all(mode, workflow ?? null, workflow ?? null, status ?? null, status ?? null,...scope?[JSON.stringify(scope)]:[], limit).map(parseRun);
    },
    /** The whole answer of a step of this run. A text from somebody's mailbox is there only for its owner. */
    output(id: string, stepId: string, owner?: string) {
      return db.prepare<unknown[], string>(`SELECT o.output FROM runtime.step_outputs o JOIN runtime.steps s ON s.id=o.step_id
        JOIN runtime.runs r ON r.id=s.run_id WHERE r.id=? AND r.mode=? AND s.id=? AND (o.owner IS NULL OR o.owner=?)`)
        .pluck().get(runId.parse(id), mode, runId.parse(stepId), owner ?? null);
    },
    /** What one block gave this owner in the completed runs of its process since a moment, newest first. */
    outputs(workflow: string, node: string, since: number, owner: string) {
      return db.prepare<unknown[], { time: number; output: string }>(`SELECT s.started_at AS time, o.output FROM runtime.step_outputs o
        JOIN runtime.steps s ON s.id=o.step_id JOIN runtime.runs r ON r.id=s.run_id
        WHERE r.mode=? AND r.workflow_id=? AND r.status='completed' AND s.node_id=? AND s.started_at>=? AND o.owner=? ORDER BY s.started_at DESC`)
        .all(mode, workflow, node, since, owner);
    },
    detail: (id: string) => runDetail.parse({ ...get(id), steps: steps(id),
      controlRevision: db.prepare('SELECT control_revision FROM runtime.runs WHERE id=? AND mode=?').pluck().get(id, mode) }),
    list: (scope?:RunAccess) => db.prepare<unknown[], RunRow>(select + (scope?visibleRun:'')+' ORDER BY r.rowid DESC LIMIT 100')
      .all(mode,...scope?[JSON.stringify(scope)]:[]).map(parseRun),
    visible: (id:string,scope:RunAccess) => !!db.prepare(select+' WHERE r.id=?'+visibleRun).get(mode,runId.parse(id),JSON.stringify(scope)),
    queued: () => db.prepare<[string], RunRow>(select +
      " WHERE r.status='queued' ORDER BY r.priority DESC,r.started_at,r.rowid LIMIT 100").all(mode).map(parseRun),
    unstarted: () => db.prepare<[string], RunRow>(select +
      " WHERE r.status='queued' AND (r.graph_revision IS NOT NULL OR r.retry_of IS NOT NULL OR e.origin_id IS NOT NULL) AND r.execution_id IS NULL").all(mode).map(parseRun),
    active: () => db.prepare<[string], RunRow>(select + " WHERE r.status IN ('running','waiting')").all(mode).map(parseRun),
    enqueue(workflow: WorkflowId, input: ProcessEvent, priority = 0, binding?: GraphRevision, origin?: RunOrigin) {
      const version = binding && graphRevision.parse(binding);
      if (['engine-check', 'sentry-fix'].includes(workflow) === !!version) throw new Error('Invalid workflow binding');
      const event = incomingEvent.parse(input);
      const id = origin ? runId.parse(origin.id) : randomUUID();
      const key = origin?.sourceEventId ? mode + ':source/' + runId.parse(origin.sourceEventId) + '/' + workflow :
        origin?.retryOf ? mode + ':retry/' + id : mode + ':' + (version ? 'graph/' + workflow + ':' : '') + event.source + ':' + event.project + ':' + event.key;
      return db.transaction(() => {
        if (origin?.retryOf) {
          const prior = get(origin.retryOf);
          if (!['failed', 'interrupted'].includes(prior.status) || prior.workflowId !== workflow ||
              !sameRevision(prior.version, version) || JSON.stringify(prior.event) !== JSON.stringify(event))
            throw new Error('Invalid retry');
        }
        const existing = db.prepare<[string, string], RunRow>(allRuns + ' WHERE e.dedup_key=?').get(mode, key);
        if (existing) {
          if (origin && (existing.id !== id || (existing.retry ?? undefined) !== origin.retryOf)) throw new Error('Run conflict');
          return { run: parseRun(existing), created: false };
        }
        const eventId = randomUUID();
        if (origin?.sourceEventId) {
          const destination = db.prepare(`SELECT 1 FROM runtime.event_destinations d JOIN runtime.events e ON e.id=d.event_id
            WHERE e.id=? AND e.mode=? AND d.workflow_id=? AND d.run_id=?`).get(origin.sourceEventId, mode, workflow, id);
          if (!destination || origin.retryOf) throw new Error('Invalid event destination');
        }
        db.prepare('INSERT INTO runtime.events (id,source,dedup_key,payload,origin_id) VALUES (?,?,?,?,?)')
          .run(eventId, event.source, key, JSON.stringify(event), origin?.sourceEventId ?? null);
        db.prepare(`INSERT INTO runtime.runs (id,workflow_id,event_id,mode,status,priority,started_at,graph_revision,graph_digest,retry_of)
          VALUES (?,?,?,?,'queued',?,?,?,?,?)`).run(id, workflowId.parse(workflow), eventId, mode, runPriority.parse(priority), Date.now(), version?.revision ?? null, version?.digest ?? null, origin?.retryOf ?? null);
        overview.transition(id, 'queued');
        return { run: get(id), created: true };
      }).immediate();
    },
    claim(slots: number, allowed: WorkflowId[]) {
      if (!allowed.length) return;
      const workflows = JSON.stringify(allowed.map(name => workflowId.parse(name)));
      return db.transaction(() => {
        if (overview.state().paused) return;
        const count = db.prepare("SELECT count(*) FROM runtime.runs WHERE status='running' AND mode=?").pluck().get(mode) as number;
        if (count >= slots) return;
        const next = db.prepare<[string, string], { id: string }>(`SELECT id FROM runtime.runs WHERE status='queued'
          AND mode=? AND workflow_id IN (SELECT value FROM json_each(?))
          ORDER BY priority DESC, started_at, rowid LIMIT 1`).get(mode, workflows);
        if (!next) return;
        setStatus(next.id, 'queued', 'running');
        db.prepare(`UPDATE runtime.runs SET dispatched_at=COALESCE(dispatched_at,?) WHERE id=?`).run(Date.now(), next.id);
        return get(next.id);
      }).immediate();
    },
    bind(id: string, execution: string, workflow: string) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(workflow)) throw new Error('Invalid workflow');
      const result = db.prepare(`UPDATE runtime.runs SET execution_id=?,engine_workflow=?
        WHERE id=? AND mode=? AND status='running' AND execution_id IS NULL`).run(executionId.parse(execution), workflow, id, mode);
      if (!result.changes) throw new Error('Cannot bind execution');
    },
    begin(id: string, kind: StepKind, node?: string) {
      if (graphStep.safeParse(kind).success !== (node !== undefined)) throw new Error('Invalid step binding');
      return db.transaction(() => {
        if (get(id).status !== 'running' || steps(id).length >= 100) throw new Error('Step rejected');
        const step = randomUUID();
        // Cancellation targets the whole run. Keep it valid while the same slot
        // moves through read-only graph steps. A new wait, decision or external
        // action invalidates a command based on the preceding state.
        if (!['dispatch', 'collect', 'agent', 'compose'].includes(kind)) {
          db.prepare('UPDATE runtime.runs SET control_revision=control_revision+1 WHERE id=?').run(id);
        }
        db.prepare(`INSERT INTO runtime.steps (id,run_id,kind,status,started_at,node_id) VALUES (?,?,?,'running',?,?)`)
          .run(step, id, kind, Date.now(), node === undefined ? null : workflowKey.parse(node));
        return activeStep(id)!;
      }).immediate();
    },
    complete(stepId: string, meta?: StepReport) {
      return db.transaction(() => {
        if (meta?.threadId && db.prepare(`SELECT 1 FROM runtime.steps s JOIN runtime.runs r ON s.run_id=r.id
          WHERE s.thread_id=? AND r.mode=? AND s.run_id<>(SELECT run_id FROM runtime.steps WHERE id=?) LIMIT 1`)
          .get(meta.threadId, mode, stepId)) throw new Error('Thread belongs to another run');
        return setStep(stepId, 'completed', meta);
      }).immediate();
    },
    wait(id: string) {
      return db.transaction(() => {
        const step = activeStep(id);
        if ((step?.kind !== 'approval' && step?.kind !== 'permission' && step?.kind !== 'communicate' && step?.kind !== 'wait' &&
          step?.kind !== 'browser' && step?.kind !== 'agent') || step.status !== 'running') throw new Error('Missing approval step');
        setStatus(id, 'running', 'waiting', step.kind === 'wait');
        return setStep(step.id, 'waiting');
      }).immediate();
    },
    resolveWait(id: string, stepId: string, outcome: ReplyOutcome) {
      return db.transaction(() => {
        const step = activeStep(id);
        if (step?.kind !== 'wait' || step.id !== stepId || step.status !== 'waiting') throw new Error('Stale reply');
        setStatus(id, 'waiting', 'queued');
        const message = commChannel.safeParse(get(id).event.source).success;
        return setStep(step.id, 'completed', { summary: outcome === 'reply' ?
          (message ? 'Получен ответ в беседе' : 'Получен ответ в MR') : 'Срок истёк без ответа' });
      }).immediate();
    },
    confirmMessage(id:string,stepId:string,operation:string) {
      return db.transaction(()=>{
        const step = activeStep(id);
        if (step?.kind!=='communicate' || step.id!==stepId || step.status!=='waiting' ||
            !db.prepare(`SELECT 1 FROM runtime.comm_steps s JOIN runtime.comm_outbox o ON s.thread_id=o.thread_id
              JOIN runtime.approvals a ON a.id=o.approval_id JOIN runtime.runs r ON s.run_id=r.id
              WHERE r.id=? AND r.mode=? AND r.execution_id=s.execution_id AND r.graph_digest=s.graph_digest
              AND s.step_id=? AND o.operation=? AND o.state='confirmed' AND a.decision='approve' AND a.actor='user'
              AND a.item_id=s.thread_id AND json_extract(o.receipt,'$.operation')=o.operation
              AND json_extract(o.receipt,'$.digest')=a.digest
              AND json_extract(a.snapshot,'$[3].runId')=r.id AND json_extract(a.snapshot,'$[3].source')=s.snapshot`)
              .get(id,mode,stepId,runId.parse(operation))) throw new Error('Missing receipt');
        // Set the cursor before n8n is allowed to resume. A reply may arrive
        // between this commit and registration of the next step.
        if (!db.prepare(`UPDATE runtime.comm_steps SET operation=?,reply_cursor=(
            SELECT COALESCE(MAX(rowid),0) FROM runtime.comm_incoming)
            WHERE run_id=? AND step_id=? AND operation IS NULL`).run(operation,id,stepId).changes)
          throw new Error('Already delivered');
        setStatus(id,'waiting','queued');
        return setStep(stepId,'completed',{summary:'Доставка подтверждена'});
      }).immediate();
    },
    resume(id: string, meta?: StepReport) {
      return db.transaction(() => {
        const step = activeStep(id);
        if ((step?.kind !== 'approval' && step?.kind !== 'permission' && step?.kind !== 'browser' && step?.kind !== 'agent') || step.status !== 'waiting')
          throw new Error('Missing pending approval');
        // Only a browser step (S7-09) and an agent step (S8-06) report what they did; an approval's report is its card.
        if (meta && step.kind !== 'browser' && step.kind !== 'agent') throw new Error('Unexpected step report');
        setStatus(id, 'waiting', 'queued');
        return setStep(step.id, 'completed', meta);
      }).immediate();
    },
    finish(id: string, status: 'completed' | 'failed' | 'cancelled' | 'interrupted', revision?: number) {
      return db.transaction(() => {
        const current = get(id);
        if (revision !== undefined) {
          if (status !== 'cancelled' || !db.prepare(`SELECT 1 FROM runtime.runs WHERE id=? AND mode=?
            AND control_revision=? AND finished_at IS NULL`).get(id, mode, revision)) throw new Error('Stale cancellation');
          overview.audit('queue.cancelled', id, [revision]);
        }
        if (!['queued', 'running', 'waiting'].includes(current.status)) return;
        const step = activeStep(id);
        if (status === 'completed' && (step || current.status !== 'running')) throw new Error('Incomplete execution');
        const finish = Date.now();
        db.prepare('UPDATE runtime.runs SET status=?,control_revision=control_revision+1,finished_at=? WHERE id=?').run(status, finish, id);
        overview.transition(id, undefined, finish);
        return { run: get(id), step: step && setStep(step.id, status), occupied: current.status === 'running' };
      }).immediate();
    },
    stranded: () => db.prepare<[string], RunRow>(select + ` WHERE r.status IN ('running','waiting')
      OR (r.status='queued' AND r.execution_id IS NOT NULL)`).all(mode).map(parseRun),
  };
}
export type RunStore = ReturnType<typeof createRunStore>;
