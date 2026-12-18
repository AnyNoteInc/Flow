import type Database from 'better-sqlite3';
import { editableWorkflowId, scheduleControl, schedulePlan, type ExecutionMode, type SchedulePlan,
  type PublicationCard, type ScheduleControl } from '@flow/shared';

type Row = {
  workflowId: string; name: string; cron: string; timeZone: string; catchUp: number; enabled: number; control: number;
  nextAt: number | null; activation: string; revision: number; digest: string;
};
const select = `SELECT workflow_id AS workflowId,name,cron,time_zone AS timeZone,catch_up AS catchUp,enabled,
  next_at AS nextAt,activation,control,graph_revision AS revision,graph_digest AS digest FROM schedules
  WHERE activation IS NOT NULL AND mode=?`;
function parse({ cron, timeZone, catchUp, enabled, revision, digest, ...rest }: Row) {
  return schedulePlan.parse({ ...rest, version: { revision, digest }, enabled: enabled === 1,
    trigger: { kind: 'schedule', cron, timeZone, catchUp: catchUp === 1 } });
}

export function scheduleStore(db: Database.Database, mode: ExecutionMode) {
  function get(id: string) {
    const row = db.prepare<[string, string], Row>(select + ' AND workflow_id=?').get(mode, editableWorkflowId.parse(id));
    return row && parse(row);
  }
  const list = () => db.prepare<[string], Row>(select + ' ORDER BY enabled DESC,next_at,workflow_id').all(mode).map(parse);
  function sync(card: PublicationCard, nextAt: number | null) {
    if (card.status !== 'approved') throw new Error('Missing schedule approval');
    const { workflowId: id, trigger, version, name, action } = card.content;
    return db.transaction(() => {
      const plan = get(id);
      if (trigger.kind !== 'schedule' || action !== 'publish') {
        if (plan) db.prepare('DELETE FROM schedules WHERE workflow_id=? AND mode=?').run(id, mode);
        return;
      }
      if (card.id === plan?.activation) return;
      if (!nextAt || !Number.isSafeInteger(nextAt)) throw new Error('Missing first run');
      const enabled = plan?.enabled ?? true;
      db.prepare(`INSERT INTO schedules
        (id,workflow_id,mode,activation,graph_revision,graph_digest,name,cron,time_zone,catch_up,enabled,control,next_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          activation=excluded.activation,graph_revision=excluded.graph_revision,graph_digest=excluded.graph_digest,
          name=excluded.name,cron=excluded.cron,time_zone=excluded.time_zone,catch_up=excluded.catch_up,
          enabled=excluded.enabled,control=excluded.control,next_at=excluded.next_at`)
        .run(mode + '/' + id, id, mode, card.id, version.revision, version.digest, name, trigger.cron, trigger.timeZone,
          Number(trigger.catchUp), Number(enabled), (plan?.control ?? 0) + 1, enabled ? nextAt : null);
    }).immediate();
  }
  function control(raw: ScheduleControl, nextAt: number | null) {
    const input = scheduleControl.parse(raw);
    if (input.enabled !== (nextAt !== null)) throw new Error('Missing deadline');
    db.transaction(() => {
      const changed = db.prepare(`UPDATE schedules SET enabled=?,next_at=?,control=control+1
        WHERE mode=? AND workflow_id=? AND activation=? AND control=? AND enabled<>?`)
        .run(Number(input.enabled), nextAt, mode, input.workflowId, input.activation, input.control, Number(input.enabled));
      if (!changed.changes) throw new Error('Stale schedule');
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(Date.now(), input.enabled ? 'schedule.resumed' : 'schedule.paused', input.workflowId, JSON.stringify([input.control]));
    }).immediate();
  }
  function advance(plan: SchedulePlan, next: number) {
    if (!plan.nextAt || !Number.isSafeInteger(next) || next <= plan.nextAt) throw new Error('Invalid next occurrence');
    const result = db.prepare(`UPDATE schedules SET next_at=?
      WHERE mode=? AND workflow_id=? AND activation=? AND control=? AND next_at=? AND enabled=1`)
      .run(next, mode, plan.workflowId, plan.activation, plan.control, plan.nextAt);
    if (!result.changes) throw new Error('Schedule replaced');
  }
  return { get, list, sync, advance, control };
}
