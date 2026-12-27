import type Database from 'better-sqlite3';
import { commChannel, queueControl, type QueueControl, type QueueOverview, type ExecutionMode, type OverviewEntry } from '@flow/shared';

type Period = QueueOverview['periods'][number];

/** Runs started by a message of the removed channels may hold a private conversation (S8-03). No screen, list or total shows them. */
export const visibleRun = ` AND EXISTS (SELECT 1 FROM runtime.events origin WHERE origin.id=r.event_id
  AND origin.source NOT IN ('${commChannel.options.join("','")}'))`;

export function overviewStore(db: Database.Database, mode: ExecutionMode) {
  function state() {
    const row = db.prepare<[string], { paused: number; revision: number }>(
      'SELECT paused,revision FROM runtime.queue_controls WHERE mode=?').get(mode);
    return { paused: !!row?.paused, revision: row?.revision ?? 0 };
  }

  function audit(action: string, target: string, fields: unknown[]) {
    db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
      .run(Date.now(), action, target, JSON.stringify(fields));
  }
  function control(input: Exclude<QueueControl, { kind: 'cancel' }>) {
    const change = queueControl.parse(input);
    db.transaction(() => {
      if (change.kind === 'pause') {
        const before = state();
        if (before.revision !== change.revision || before.paused === change.paused) throw new Error('Stale queue control');
        db.prepare(`INSERT INTO runtime.queue_controls(mode,paused,revision) VALUES(?,?,?)
          ON CONFLICT(mode) DO UPDATE SET paused=excluded.paused,revision=excluded.revision`)
          .run(mode, Number(change.paused), change.revision + 1);
        audit(change.paused ? 'queue.paused' : 'queue.resumed', mode, [change.revision]);
      } else if (change.kind === 'priority') {
        const result = db.prepare(`UPDATE runtime.runs SET priority=?,control_revision=control_revision+1
          WHERE id=? AND mode=? AND status='queued' AND control_revision=? AND priority<>?`)
          .run(change.priority, change.runId, mode, change.revision, change.priority);
        if (!result.changes) throw new Error('Stale priority');
        audit('queue.priority', change.runId, [change.priority, change.revision]);
      } else throw new Error('Unexpected queue command');
    }).immediate();
  }

  // Called inside the same transaction as the state change, including a resumed
  // approval. Waiting for a reply never counts as human decision time.
  function transition(run: string, phase?: Period['phase'], now = Date.now()) {
    const last = db.prepare<[number, string], { until: number }>(`UPDATE runtime.run_periods
      SET until=max(since,?) WHERE run_id=? AND until IS NULL RETURNING until`).get(now, run);
    if (phase) db.prepare('INSERT INTO runtime.run_periods(run_id,phase,since) VALUES(?,?,?)')
      .run(run, phase, last?.until ?? now);
  }

  function summary(now = Date.now()) {
    const cutoff = now - 86_400_000;
    const filter = ` FROM runtime.runs r WHERE r.mode=? AND r.history_pruned_at IS NULL
      AND (r.finished_at IS NULL OR r.finished_at>=?)` + visibleRun;
    const params = [mode, cutoff];
    const totals = db.prepare<unknown[], QueueOverview['totals']>(`SELECT
      count(*) FILTER(WHERE status='running') AS running,
      count(*) FILTER(WHERE status='queued') AS queued,
      count(*) FILTER(WHERE status='waiting') AS waiting,
      count(*) FILTER(WHERE status='waiting' AND EXISTS(SELECT 1 FROM runtime.steps s
        WHERE s.run_id=r.id AND s.kind='wait' AND s.status='waiting')) AS replies,
      count(*) FILTER(WHERE status='completed') AS completed,
      count(*) FILTER(WHERE status IN ('failed','interrupted')) AS errors` + filter).get(...params)!;
    // Totals are never derived from the bounded list shown on the board.
    const runs = db.prepare<unknown[], OverviewEntry>(`WITH ranked AS (
      SELECT r.*,r.rowid AS ordering, row_number() OVER (
        PARTITION BY CASE WHEN status IN ('failed','interrupted') THEN 'errors'
          WHEN status IN ('completed','cancelled') THEN 'closed' ELSE status END
        ORDER BY CASE WHEN status='queued' THEN priority END DESC,
          CASE WHEN status='queued' THEN started_at END,finished_at DESC,r.rowid
      ) AS pos ` + filter + `)
      SELECT r.id,r.control_revision AS revision,r.workflow_id AS workflowId,
        COALESCE(json_extract(e.payload,'$.issue.shortId'),json_extract(e.payload,'$.title')) AS title,
        json_extract(e.payload,'$.source') AS source,json_extract(e.payload,'$.project') AS project,
        r.graph_revision AS version,r.status,r.priority,r.started_at AS created,r.finished_at AS ended,
        (SELECT kind FROM runtime.steps WHERE run_id=r.id ORDER BY rowid DESC LIMIT 1) AS step,
        (SELECT id FROM runtime.inbox_items WHERE run_id=r.id AND status<>'expired'
          AND (r.status='waiting' OR status<>'pending') ORDER BY rowid DESC LIMIT 1) AS card
      FROM ranked r JOIN runtime.events e ON e.id=r.event_id
      WHERE pos<=CASE WHEN r.status IN ('failed','interrupted') THEN 32 ELSE 100 END
      ORDER BY r.status,r.pos`).all(...params);
    const periods = db.prepare<[string, number], Period>(`SELECT run_id AS runId,phase,since,until FROM runtime.run_periods
      WHERE run_id IN (SELECT value FROM json_each(?)) AND (until IS NULL OR until>=?) ORDER BY id DESC LIMIT 5000`)
      .all(JSON.stringify(runs.map(item => item.id)), now - 3_600_000).reverse();
    return { now, runs, periods, totals, ...state() };
  }
  return { state, control, transition, summary, audit };
}
