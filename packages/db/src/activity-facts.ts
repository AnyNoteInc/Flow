import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { audience,records } from './comm-history.js';
import { commChannel,activityFact, type ActionKind, type ActivityFact, type ExecutionMode } from '@flow/shared';

type Data = Omit<ActivityFact, 'key' | 'mode' | 'duration'> & { duration?: number };
type Scope = Pick<ActivityFact, 'runId' | 'workflowId' | 'repo' | 'channel'>;
type Run = Required<Scope> & { created: number; finished: number | null; status: string;
  owner:string|null;connection:string|null;revision:number|null };
type Approval = { id: string; itemId: string; kind: string; type: string; at: number; created: number;
  run: string | null; workflow: string | null; version: number };
type Audit = { id: number; ts: number; action: string; target: string; fields: string };
/** The primary key of a stored activity row. */
export const activityKey = (mode: ExecutionMode, id: string, kind: string, at: number) =>
  createHash('sha256').update([mode, id, kind, at].join(':')).digest('hex');
export type Progress = { approvals: number; audit: number; zone: string };

function outcome(value: string): value is 'completed' | 'failed' | 'interrupted' | 'cancelled' {
  return ['completed', 'failed', 'interrupted', 'cancelled'].includes(value);
}
function role(step: string, configured: string | null): ActivityFact['agent'] {
  if (step === 'develop') return 'developer';
  if (step === 'review') return 'reviewer';
  if (step === 'verify') return 'tester';
  if (step === 'agent' && (configured === 'developer' || configured === 'reviewer' || configured === 'analyst')) return configured;
  return 'process';
}

export function projectActivity(db: Database.Database, mode: ExecutionMode, cursor: Progress, add: (fact: ActivityFact) => void) {
  function emit(id: string, data: Data) {
    const key = activityKey(mode,id,data.kind,data.at);
    const result = activityFact.safeParse({ key, mode, duration: 0, ...data });
    if (result.success) add(result.data);
  }

  const runFields = `SELECT r.id AS runId,r.workflow_id AS workflowId,json_extract(e.payload,'$.project') AS repo,
    json_extract(e.payload,'$.source') AS channel,r.started_at AS created,r.finished_at AS finished,r.status,
    t.owner,t.connection,i.access_revision AS revision
    FROM runtime.runs r JOIN runtime.events e ON e.id=r.event_id LEFT JOIN runtime.comm_incoming i ON i.id=e.origin_id
    LEFT JOIN runtime.threads t ON t.id=i.thread_id AND t.mode=r.mode WHERE r.mode=?`;
  const lookup = db.prepare<[string, string], Run>(runFields + ' AND r.id=?');
  function contextOf(row:Run) {
    const {runId,workflowId,repo,channel,owner,connection,revision}=row;
    const tag=commChannel.safeParse(channel).success ? owner && connection && revision!==null ?
      audience(mode,owner,channel,connection,revision) : 'unavailable' : undefined;
    return {runId,workflowId,repo,channel,audience:tag};
  }
  function scope(run?:string|null):Scope & {audience?:string} {
    const record = run && lookup.get(mode, run);
    return record ? contextOf(record) : {};
  }

  const pending = db.prepare<[string], Run>(runFields + ' AND r.id IN (SELECT run_id FROM runtime.activity_dirty)').all(mode);
  const steps = db.prepare<[string], { id: string; at: number; kind: string; role: string | null; status: string }>(`
    SELECT s.id,s.kind,s.status,s.finished_at AS at,
      (SELECT json_extract(n.value,'$.parameters.role') FROM runtime.workflow_changes w, json_each(w.document,'$.nodes') n
        WHERE w.mode=r.mode AND w.workflow_id=r.workflow_id AND w.revision=r.graph_revision AND w.digest=r.graph_digest
          AND n.type='object' AND json_extract(n.value,'$.type')='agent' AND json_extract(n.value,'$.id')=s.node_id LIMIT 1) AS role
    FROM runtime.steps s JOIN runtime.runs r ON r.id=s.run_id WHERE s.run_id=? AND s.finished_at IS NOT NULL`);
  const waits = db.prepare<[string], { id: number; since: number; until: number;phase:string }>(
    "SELECT id,since,until,phase FROM runtime.run_periods WHERE run_id=? AND phase IN ('waiting','reply') AND until IS NOT NULL");
  const clean = db.prepare('DELETE FROM runtime.activity_dirty WHERE run_id=?');
  for (const row of pending) {
    const {runId,channel,created,status,finished}=row;
    const context=contextOf(row);
    if (channel === 'manual') emit(runId, { ...context, actor: 'me', kind: 'manual', at: created });
    if (finished !== null && outcome(status)) emit(runId, {
      ...context, actor: 'agents', kind: status, at: finished, agent: 'process',
    });
    for (const step of steps.all(runId)) {
      if (step.kind === 'dispatch') continue;
      emit(step.id, { ...context, actor: 'agents', agent: role(step.kind, step.role), at: step.at, stepId: step.id,
        kind: !context.audience && step.kind === 'compose' && step.status === 'completed' ? 'draft' : 'step' });
    }
    for (const wait of waits.all(runId)) {
      if (wait.phase==='reply' && !context.audience) continue;
      emit(runId + ':' + wait.id, {
        ...context, actor:'agents',agent:'process',channel:context.audience?channel:'inbox',
        kind:wait.phase==='reply'?'replyWait':'wait',at:wait.until,duration:wait.until-wait.since,
      });
    }
    clean.run(runId);
  }

  for (const row of records(db,mode,cursor)) {
    const {kind,thread,at,id,created,run}=row;
    if (kind==='later' || kind==='resume') continue;
    // A bot receipt and its originating workflow may have different grants.
    // Keep run references in the independently authorized run projection.
    const context={channel:row.source,itemId:thread,audience:row.audience};
    if (kind==='draft' || kind==='sent') emit(id,{...context,actor:'agents',agent:'process',kind,at});
    else {
      emit(id,{...context,actor:'me',kind,at});
      // Process approval time is already measured by its confirmed pause.
      if (!run && kind!=='edit' && created<=at)
        emit(id,{...context,actor:'agents',agent:'process',kind:'wait',at,duration:at-created});
    }
  }

  // Decisions live in approvals. Their accompanying audit rows are not another action.
  const approvals = db.prepare<[number, string], Approval>(`SELECT a.id,a.item_id AS itemId,a.ts AS at,
    a.version,i.created_at AS created,a.decision AS kind,json_extract(i.content,'$.kind') AS type,i.run_id AS run,
    COALESCE(i.workflow_id,json_extract(i.content,'$.command.workflowId')) AS workflow
    FROM runtime.approvals a JOIN runtime.inbox_items i ON i.id=a.item_id
    LEFT JOIN runtime.runs r ON r.id=i.run_id
    WHERE a.rowid>? AND coalesce(r.mode,i.mode)=? AND a.actor='user'`).all(cursor.approvals, mode);
  for (const row of approvals) {
    if (row.type==='comm' || !['approve','reject','return','edit'].includes(row.kind)) continue;
    const context = row.run ? scope(row.run) : row.workflow ? { workflowId: row.workflow } : {};
    // Account-scoped cards are visible only through their owner's Inbox.
    const privateItem = row.type?.startsWith('watch') || row.type?.startsWith('memory') || row.type === 'mail' || row.type === 'tool' ||
      row.type === 'browser' || row.type === 'computerAsk';
    emit(row.id, { ...context, actor: 'me', at: row.at, kind: row.kind as ActionKind, channel: 'inbox',
      ...(!privateItem && { itemId: row.itemId }) });
    if (!row.run && row.kind !== 'edit' && row.created <= row.at) emit(row.id, {
      ...context, actor: 'agents', agent: 'process', at: row.at, channel: 'inbox', kind: 'wait', duration: row.at - row.created,
    });
  }

  const actions = db.prepare<[number, string, string, string], Audit>(`SELECT a.id,a.ts,a.action,a.target,a.fields
    FROM runtime.audit_log a LEFT JOIN runtime.activity_audits b ON b.id=a.id
    WHERE a.id>? AND (b.mode=? OR (b.id IS NULL AND a.action IN (?,?)))`)
    .all(cursor.audit, mode, mode + '.mr', mode + '.draft');
  for (const { id, ts: at, action, target, fields } of actions) {
    const key = 'audit:' + id + ':' + target;
    if (action === 'settings.changed' || action.startsWith('access.') || action === 'mcp.policy' ||
        action.startsWith('schedule.')) {
      emit(key, { actor: 'me', at, kind: 'settings', channel: 'settings' });
    } else if (action === 'chat.message') {
      emit('message:' + target, { actor: 'me', at, kind: 'chat', channel: 'chat' });
    } else if (action.startsWith('queue.')) {
      emit(key, { ...scope(target), actor: 'me', at, kind: 'control', channel: 'desktop' });
    } else if (action === mode + '.mr' || action === mode + '.draft') {
      const context = scope(target);
      if (context.runId) emit(key, { ...context, actor: 'agents', agent: 'process', at, kind: action.endsWith('.mr') ? 'mr' : 'draft',
        channel: action.endsWith('.mr') ? 'gitlab' : 'inbox' });
    } else if (action === 'screen.use' || action === 'screen.takeover' || action === 'screen.release') {
      const context = scope(target);
      if (!context.runId) continue;
      const base = { ...context, channel: 'desktop' as const, at };
      if (action === 'screen.use') emit(key, { ...base, actor: 'agents', agent: 'tester', kind: 'screen', duration: JSON.parse(fields)[0] });
      else emit(key, { ...base, actor: 'me', kind: action === 'screen.release' ? 'release' : 'takeover' });
    } else if (['mcp.completed', 'mcp.failed', 'mcp.denied'].includes(action)) {
      const [, agent, run, workflowId] = JSON.parse(fields);
      emit(key, { ...scope(run), channel: 'mcp', at, actor: 'agents', kind: 'tool',
        ...(agent && { agent }), ...(workflowId && { workflowId }) });
    }
  }
  const approvalsId = db.prepare<[], number>('SELECT coalesce(max(rowid),0) FROM runtime.approvals').pluck().get()!;
  const audit = db.prepare<[], number>('SELECT coalesce(max(id),0) FROM runtime.audit_log').pluck().get()!;
  return { approvals: approvalsId, audit };
}
