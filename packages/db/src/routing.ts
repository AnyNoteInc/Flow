import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  digest, matchesEvent, projectName, routeAction, routedEvent, routeRule, runId, sourceKind, workflowKey,
  type ExecutionMode, type SourceKind, type GraphRevision, type RouteRule, type RoutedEvent,
} from '@flow/shared';

type SelectVersion = (rule: RouteRule) => GraphRevision | null | undefined;
type Row = { action: string; rights: string; cardId: string; delivered: number };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function routingStore(db: Database.Database, mode: ExecutionMode, rights: (id: string) => string) {
  function list() {
    const entries = db.prepare('SELECT definition FROM rules WHERE definition IS NOT NULL ORDER BY id').pluck().all();
    return entries.map(raw => routeRule.parse(JSON.parse(String(raw))));
  }
  function get(id: string) {
    const row = db.prepare('SELECT definition FROM rules WHERE id=?').pluck().get(workflowKey.parse(id));
    if (row) return routeRule.parse(JSON.parse(String(row)));
  }
  function save(input: RouteRule, seed = false) {
    const rule = routeRule.parse(input);
    return db.transaction(() => {
      const old = get(rule.id);
      if (seed && old) return old;
      if (!seed && (old?.revision ?? 0) !== rule.revision) throw new Error('Stale rule');
      if (!old && list().length >= 100) throw new Error('Rule limit');
      const next = { ...rule, revision: (old?.revision ?? 0) + 1 };
      db.prepare(`INSERT INTO rules(id,enabled,revision,definition) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,definition=excluded.definition`)
        .run(next.id, Number(next.enabled), next.revision, JSON.stringify(next));
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,'rule.saved',?,?)")
        .run(Date.now(), seed ? 'system' : 'user', next.id, JSON.stringify([next.revision, next.workflowId]));
      return next;
    }).immediate();
  }
  function deliveries(id?: string) {
    const rows = db.prepare<[string, string | null, string | null], Row>(`SELECT d.action,d.card_id AS cardId,d.rights,d.delivered
      FROM runtime.event_destinations d JOIN runtime.events e ON d.event_id=e.id WHERE e.mode=? AND json_extract(d.action,'$.kind')='route'
      AND ((? IS NULL AND d.delivered=0) OR d.event_id=?) ORDER BY d.rowid`).all(mode, id ?? null, id ?? null);
    return rows.map(row => ({ action: routeAction.parse(JSON.parse(row.action)), cardId: runId.parse(row.cardId),
      rights: digest.parse(row.rights), delivered: row.delivered === 1 }));
  }

  // One immutable source event feeds independent consumers. Each destination
  // receives its own identity, preserving runs_by_event on the execution side.
  function accept(raw: RoutedEvent, select: SelectVersion) {
    const event = routedEvent.parse(raw);
    const { source, externalId, fingerprint, project, eventType } = event;
    const at = Date.parse(event.time);
    const object = hash([mode, source, project, eventType, externalId, fingerprint, event.state, event.level]);
    const transport = 'event/' + hash([object, at, event.key]);
    return db.transaction(() => {
      const existing = db.prepare('SELECT id FROM runtime.events WHERE mode=? AND dedup_key=?').pluck().get(mode, transport);
      if (existing) return { id: runId.parse(existing), fresh: false };
      const id = randomUUID();
      db.prepare(`INSERT INTO runtime.events (id,source,dedup_key,payload,mode,occurred_at,fingerprint,external_id,event_type)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(id, source, transport, JSON.stringify(event), mode, at, fingerprint, externalId, eventType);

      const unique = new Set<string>();
      const matches = list().filter(rule => matchesEvent(rule, event)).sort((a, b) =>
        Number(b.inbox === 'ask') - Number(a.inbox === 'ask') || b.priority - a.priority);
      const chosen = [];
      for (const rule of matches) {
        const { workflowId } = rule;
        if (unique.has(workflowId)) continue;
        unique.add(workflowId);
        const version = select(rule);
        if (version === undefined) continue;
        const span = rule.windowMinutes * 60_000;
        const dupe = db.prepare(`SELECT 1 FROM runtime.event_destinations
          WHERE dedup_key=? AND workflow_id=? AND occurred_at>? AND occurred_at<? LIMIT 1`)
          .get(object, workflowId, at - span, at + span);
        if (!dupe) chosen.push(routeAction.parse({ kind: 'route', runId: randomUUID(), eventId: id, rule, event, version }));
      }
      for (const action of chosen.sort((a, b) => b.rule.priority - a.rule.priority)) {
        const dest = action.rule.workflowId;
        db.prepare(`INSERT INTO runtime.event_destinations
          (event_id,workflow_id,dedup_key,occurred_at,run_id,card_id,rights,action) VALUES (?,?,?,?,?,?,?,?)`)
          .run(id, dest, object, at, action.runId, randomUUID(), rights(dest), JSON.stringify(action));
      }
      return { id, fresh: true };
    }).immediate();
  }
  function observations(id?: string) {
    return db.prepare<[string, string | null, string | null], { id: string; payload: string }>(`SELECT id,payload FROM runtime.events
      WHERE mode=? AND origin_id IS NULL AND observed=0 AND (? IS NULL OR id=?) ORDER BY rowid`)
      .all(mode, id ?? null, id ?? null).map(row => ({ id: row.id, event: routedEvent.parse(JSON.parse(row.payload)) }));
  }
  /** S6-17.3b: what a collect step reads — events of one source and project accepted since a moment, newest first. */
  function recent(source: SourceKind, project: string, since: number, limit = 50) {
    return db.prepare(`SELECT payload FROM runtime.events WHERE mode=? AND source=? AND origin_id IS NULL AND occurred_at>=?
      AND json_extract(payload,'$.project')=? ORDER BY occurred_at DESC, rowid DESC LIMIT ?`).pluck()
      .all(mode, sourceKind.parse(source), since, projectName.parse(project), Math.min(Math.max(1, limit), 100))
      .map(raw => routedEvent.parse(JSON.parse(String(raw))));
  }
  return {
    list, get, save, accept, deliveries, observations, recent,
    observed(id: string) {
      db.prepare('UPDATE runtime.events SET observed=1 WHERE mode=? AND id=? AND origin_id IS NULL').run(mode, runId.parse(id));
    },
    delivered(id: string) {
      db.prepare(`UPDATE runtime.event_destinations SET delivered=1 WHERE run_id=?
        AND event_id IN (SELECT id FROM runtime.events WHERE mode=?)`).run(runId.parse(id), mode);
    },
  };
}
