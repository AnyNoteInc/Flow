import type Database from 'better-sqlite3';
import { commChannel,activityFact, runId, timeZoneName, type ActivityFact, type ExecutionMode, type LogLine } from '@flow/shared';
import { activityReports } from './activity-report.js';
import { projectActivity, type Progress } from './activity-facts.js';

export function activityClock(zone: string) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: timeZoneName.parse(zone),
    hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' });
  return (instant: number) => {
    const parts = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]));
    return { day: [parts.year, parts.month, parts.day].join('-'), hour: Number(parts.hour) };
  };
}

export interface RetainedActivity { fact: ActivityFact; session: string; seq: number }
export function retainedActivity(line: LogLine, mode: ExecutionMode): RetainedActivity | undefined {
  if (line.event !== 'activity.record' || line.source !== 'core' || !line.seq || !runId.safeParse(line.session).success) return;
  const value = activityFact.safeParse(line.data?.fact);
  if (value.success && (!commChannel.safeParse(value.data.channel).success || !!value.data.audience) && value.data.mode === mode && value.data.at <= Date.now() &&
      value.data.at <= Date.parse(line.ts)) return { fact: value.data, session: line.session, seq: line.seq };
}

export function activityStore(db: Database.Database, mode: ExecutionMode) {
  const cursor = () => db.prepare<[string], Progress>(
    'SELECT zone,approvals,audit FROM runtime.activity_progress WHERE mode=?').get(mode);
  function record(action: 'chat.message' | 'screen.use' | 'screen.takeover' | 'screen.release', id: string, duration = 0) {
    if (!Number.isSafeInteger(duration) || duration < 0) throw new Error('Invalid interval');
    db.prepare('INSERT INTO runtime.audit_log (ts,actor,action,target,fields) VALUES (?,?,?,?,?)')
      .run(Date.now(), action === 'screen.use' ? 'thread' : 'user', action, runId.parse(id), JSON.stringify([duration]));
  }
  function attach({ fact, session, seq }: RetainedActivity) {
    // A log never updates permissions, runs or approvals. A matching record may
    // only supply the original location of the corresponding read-only event.
    if (fact.mode !== mode || !Number.isSafeInteger(seq) || seq < 1) return;
    db.prepare(`UPDATE runtime.activity_events SET session=?,seq=?
      WHERE mode=? AND event_key=? AND session IS NULL AND body=?`)
      .run(runId.parse(session), seq, mode, fact.key, JSON.stringify(fact));
  }
  function linked(line: LogLine) {
    const record = retainedActivity(line, mode);
    if (record) attach(record);
  }
  function refresh(zone: string, history: RetainedActivity[] = [], full = false) {
    const clock = activityClock(zone);
    return db.transaction(() => {
      const progress = cursor();
      const all = full || !progress || progress.zone !== zone;
      const days = new Set<string>();
      if (all) {
        db.prepare('INSERT OR IGNORE INTO runtime.activity_dirty SELECT id FROM runtime.runs WHERE mode=?').run(mode);
        if (progress && progress.zone !== zone) {
          const move = db.prepare('UPDATE runtime.activity_events SET day=?,hour=? WHERE mode=? AND event_key=?');
          const rows = db.prepare<[string], { key: string; ts: number }>(
            'SELECT event_key AS key,ts FROM runtime.activity_events WHERE mode=?').all(mode);
          for (const row of rows) {
            const { day, hour } = clock(row.ts);
            move.run(day, hour, mode, row.key);
          }
        }
      }
      const insert = db.prepare(`INSERT INTO runtime.activity_events(mode,event_key,ts,day,hour,actor,body,historical)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(mode,event_key) DO UPDATE SET body=excluded.body,historical=0,session=NULL,seq=NULL
        WHERE excluded.historical=0 AND json_extract(excluded.body,'$.audience') IS NOT NULL
          AND json_extract(activity_events.body,'$.audience') IS NULL`);
      const confirmed=new Set<string>();
      function add(fact: ActivityFact, historical = false) {
        if (!historical && fact.kind==='sent') confirmed.add(fact.key);
        const { day, hour } = clock(fact.at);
        const row = insert.run(mode, fact.key, fact.at, day, hour, fact.actor, JSON.stringify(fact), Number(historical));
        if (row.changes) days.add(day);
      }
      const positions = projectActivity(db, mode, all ? { zone, approvals: 0, audit: 0 } : progress, add);
      // Audit records are append-only, but a damaged or missing receipt
      // must no longer count as a delivery after a full rebuild.
      if (all) db.prepare(`DELETE FROM runtime.activity_events WHERE mode=? AND historical=0
        AND json_extract(body,'$.kind')='sent' AND event_key NOT IN (SELECT value FROM json_each(?))`)
        .run(mode,JSON.stringify([...confirmed]));
      // Keep even a collection of untrusted, individually valid intervals
      // within the integer range of both SQLite and the UI.
      let budget = Number.MAX_SAFE_INTEGER / 2;
      if (history.length) budget -= db.prepare<[string], number>(
        "SELECT total(json_extract(body,'$.duration')) FROM runtime.activity_events WHERE mode=?").pluck().get(mode)!;
      for (const item of history) {
        const value = activityFact.safeParse(item.fact);
        if (!value.success || value.data.mode !== mode || value.data.at > Date.now() ||
            value.data.duration > budget || !runId.safeParse(item.session).success ||
            !Number.isSafeInteger(item.seq) || item.seq < 1) continue;
        if (value.data.kind==='sent' && !confirmed.has(value.data.key) &&
            db.prepare('SELECT 1 FROM runtime.threads WHERE id=? AND mode=?').get(value.data.itemId,mode)) continue;
        budget -= value.data.duration;
        add(value.data, true);
        attach({ ...item, fact: value.data });
      }
      if (all || days.size) {
        const filter = ' WHERE mode=? AND (? IS NULL OR day IN (SELECT value FROM json_each(?)))';
        const affected = all ? null : JSON.stringify([...days]);
        db.prepare('DELETE FROM runtime.activity_daily' + filter).run(mode, affected, affected);
        db.prepare(`INSERT INTO runtime.activity_daily(mode,day,hour,actor,workflow,repo,agent,channel,kind,count,elapsed,recovered,audience)
          SELECT mode,day,hour,actor,coalesce(json_extract(body,'$.workflowId'),''),coalesce(json_extract(body,'$.repo'),''),
            coalesce(json_extract(body,'$.agent'),''),coalesce(json_extract(body,'$.channel'),''),
            json_extract(body,'$.kind'),count(*),sum(json_extract(body,'$.duration')),sum(historical),coalesce(json_extract(body,'$.audience'),'')
          FROM runtime.activity_events` + filter + ' GROUP BY 1,2,3,4,5,6,7,8,9,13').run(mode, affected, affected);
      }
      if (all || positions.approvals !== progress.approvals || positions.audit !== progress.audit) {
        db.prepare(`INSERT INTO runtime.activity_progress(mode,zone,approvals,audit) VALUES(?,?,?,?)
          ON CONFLICT(mode) DO UPDATE SET zone=excluded.zone,approvals=excluded.approvals,audit=excluded.audit`)
          .run(mode, zone, positions.approvals, positions.audit);
      }
      return all || !!days.size;
    }).immediate();
  }
  function unlinked() {
    return db.prepare<[string], string>(`SELECT body FROM runtime.activity_events
      WHERE mode=? AND historical=0 AND session IS NULL ORDER BY ts,event_key`)
      .pluck().all(mode).map(raw => activityFact.parse(JSON.parse(raw)));
  }
  return { ...activityReports(db, mode), refresh, record, linked, unlinked,
    recovered: () => !!db.prepare('SELECT recovered FROM runtime.activity_progress WHERE mode=?').pluck().get(mode),
    markRecovered() { db.prepare('UPDATE runtime.activity_progress SET recovered=1 WHERE mode=?').run(mode); },
  };
}
