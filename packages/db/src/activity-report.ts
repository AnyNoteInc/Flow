import type Database from 'better-sqlite3';
import { activityFact, activityQuery, activityReport, dayQuery, dayReport,
  type ActionKind, type ActivityQuery, type ActivityTotals, type DayQuery, type ExecutionMode } from '@flow/shared';

function totals(): ActivityTotals {
  return { count: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0, approve: 0, reject: 0, return: 0,
    edit: 0, mr: 0, draft: 0, sent: 0, waitMs: 0, replyMs:0, screenMs: 0, tokens: null };
}
type Aggregate = {
  day: string; hour: number; kind: ActionKind; label: string; count: number; elapsed: number; recovered: number;
};
function count(result: ActivityTotals, row: Aggregate) {
  result.count += row.count;
  if (row.kind === 'screen') result.screenMs += row.elapsed;
  else if (row.kind==='replyWait') result.replyMs+=row.elapsed;
  else if (row.kind === 'wait') result.waitMs += row.elapsed;
  else if (row.kind === 'completed' || row.kind === 'failed' || row.kind === 'interrupted' || row.kind === 'cancelled' ||
      row.kind === 'approve' || row.kind === 'reject' || row.kind === 'return' || row.kind === 'edit' ||
      row.kind === 'mr' || row.kind === 'draft' || row.kind === 'sent') result[row.kind] += row.count;
}

export function activityReports(db: Database.Database, mode: ExecutionMode) {
  function query(input: ActivityQuery,access:readonly string[]=[]) {
    const allowed=JSON.stringify(['',...access]);
    const { from, to, who, groupBy } = activityQuery.parse(input);
    const column = groupBy ? { process: 'workflow', repo: 'repo', agent: 'agent', channel: 'channel' }[groupBy] : "'all'";
    const zone = db.prepare<[string], string>('SELECT zone FROM runtime.activity_progress WHERE mode=?').pluck().get(mode);
    const first = db.prepare<[string,string], string | null>('SELECT min(day) FROM runtime.activity_daily WHERE mode=? AND audience IN (SELECT value FROM json_each(?))').pluck().get(mode,allowed);
    const weekly = new Date(Date.parse(to) - 6 * 86_400_000).toISOString().slice(0, 10);
    const summary = totals();
    const groups = new Map<string, ActivityTotals>();
    const daily = new Map<string, { date: string; group: string; count: number }>();
    const hours = new Map<string, { date: string; hour: number; count: number }>();
    const rows = db.prepare<unknown[], Aggregate>(`SELECT day,hour,kind,${column} AS label,
      sum(count) AS count,sum(elapsed) AS elapsed,sum(recovered) AS recovered FROM runtime.activity_daily
      WHERE mode=? AND audience IN (SELECT value FROM json_each(?)) AND day BETWEEN ? AND ? AND (?='all' OR actor=?) GROUP BY day,hour,kind,label ORDER BY day,hour`);
    let recovered = 0;
    for (const row of rows.iterate(mode,allowed, from, to, who, who)) {
      const key = row.day + ':' + row.label;
      const entry = daily.get(key) ?? { group: row.label, date: row.day, count: 0 };
      entry.count += row.count;
      daily.set(key, entry);
      const group = groups.get(row.label) ?? totals();
      count(group, row);
      groups.set(row.label, group);
      count(summary, row);
      recovered += row.recovered;
      if (row.day >= weekly) {
        const slot = row.day + ':' + row.hour;
        const value = hours.get(slot) ?? { date: row.day, hour: row.hour, count: 0 };
        value.count += row.count;
        hours.set(slot, value);
      }
    }
    return activityReport.parse({ first, recovered, timeZone: zone, totals: summary, entries: [...daily.values()],
      hours: [...hours.values()], groups: [...groups].map(([group, totals]) => ({ group, totals }))
        .sort((a, b) => b.totals.count - a.totals.count || a.group.localeCompare(b.group)) });
  }

  type Row = { body: string; historical: number; active: string | null; card: string | null; session: string | null; seq: number | null };
  function day(input: DayQuery, sessions?: Set<string>,access:readonly string[]=[]) {
    const { date, hour, who, before } = dayQuery.parse(input);
    const rows = db.prepare<unknown[],Row>(`
      SELECT a.body,a.historical,a.session,a.seq,r.id AS active,i.id AS card FROM runtime.activity_events a
      LEFT JOIN runtime.runs r ON a.historical=0 AND r.id=json_extract(a.body,'$.runId')
        AND r.mode=a.mode AND r.history_pruned_at IS NULL
      LEFT JOIN runtime.inbox_items i ON a.historical=0 AND i.id=json_extract(a.body,'$.itemId')
        AND (i.run_id=r.id OR (i.run_id IS NULL AND i.mode=a.mode))
      WHERE a.mode=? AND coalesce(json_extract(a.body,'$.audience'),'') IN (SELECT value FROM json_each(?)) AND a.day=? AND (?='all' OR a.actor=?) AND (? IS NULL OR a.hour=?)
        AND (? IS NULL OR (a.ts,a.event_key)<(?,?)) ORDER BY a.ts DESC,a.event_key DESC LIMIT 81`)
      .all(mode, JSON.stringify(['',...access]), date, who, who, hour ?? null, hour ?? null, before?.at ?? null, before?.at ?? 0, before?.key ?? '');
    const items = rows.slice(0, 80).map(row => {
      const { key, at, actor, kind, duration, workflowId, repo, channel, agent, stepId } = activityFact.parse(JSON.parse(row.body));
      return { key, at, actor, kind, duration, workflowId, repo, channel, agent, historical: !!row.historical,
        ...(row.active && { runId: row.active, stepId }), ...(row.card && { itemId: row.card }),
        ...(row.session && row.seq && (!sessions || sessions.has(row.session)) && { log: { session: row.session, seq: row.seq } }) };
    });
    const last = items.at(-1);
    return dayReport.parse({ items, ...(rows.length > items.length && last && { next: { at: last.at, key: last.key } }) });
  }
  return { query, day };
}
