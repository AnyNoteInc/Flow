import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  appliedVersion, describeGraphChanges, editableWorkflowId, graphRevision, sameRevision, versionedWorkflow, workflowActor,
  workflowTestReport, type WorkflowTestReport, workflowChange, type AppliedVersion, type ExecutionMode, type GraphRevision, type VersionedWorkflow, type WorkflowActor,
} from '@flow/shared';

type Row = { document: string; revision: number; digest: string; status: string; ts: number; author: string; summary: string };
export function graphHistory(db: Database.Database, mode: ExecutionMode) {
  const key = (id: string) => 'workflows/' + mode + '/' + editableWorkflowId.parse(id) + '.json';
  function applied(id: string) {
    const record = db.prepare('SELECT status,digest,revision FROM config_index WHERE path=?').get(key(id));
    return record ? appliedVersion.parse(record) : null;
  }
  const rows = 'SELECT * FROM runtime.workflow_changes WHERE mode=? AND workflow_id=?';
  function parse(row: Row) {
    return versionedWorkflow.parse({ revision: row.revision, digest: row.digest, graph: JSON.parse(row.document) });
  }
  function get(id: string, revision: number) {
    const row = db.prepare<[string, string, number], Row>(rows + ' AND revision=?').get(mode, id, revision);
    if (!row) throw new Error('Missing revision');
    const record = parse(row);
    if (record.graph.id !== id) throw new Error('Mismatched workflow');
    return record;
  }
  function latest(id: string) {
    const row = db.prepare<[string, string], Row>(rows + ' ORDER BY revision DESC LIMIT 1').get(mode, id);
    return row ? parse(row) : null;
  }
  function history(id: string) {
    return db.prepare<[string, string], Row>(rows + ' ORDER BY revision DESC LIMIT 100').all(mode, id)
      .map(row => workflowChange.parse({
        revision: row.revision, digest: row.digest, status: row.status, time: new Date(row.ts).toISOString(),
        actor: JSON.parse(row.author), summary: row.summary,
      }));
  }
  function record(item: VersionedWorkflow, source: WorkflowActor, status: 'draft' | AppliedVersion['status'] = 'draft') {
    const { revision, graph, digest } = versionedWorkflow.parse(item);
    const actor = workflowActor.parse(source);
    const now = Date.now();
    const previous = latest(graph.id);
    const summary = describeGraphChanges(previous?.graph, graph).join(' · ').slice(0, 500) || 'Версия восстановлена';
    db.prepare(`INSERT INTO runtime.workflow_changes
      (id,mode,workflow_id,revision,status,ts,digest,author,document,summary) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), mode, graph.id, revision, status, now, digest, JSON.stringify(actor), JSON.stringify(graph), summary);
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(now, actor.by, 'workflow.' + actor.tool, graph.id, JSON.stringify([revision, digest]));
    return item;
  }
  return {
    applied, latest, history, get,
    author(id: string, revision: number) {
      const row = db.prepare<[string, string, number], Row>(rows + ' AND revision=?').get(mode, id, revision);
      if (!row) throw new Error('Missing author');
      return workflowActor.parse(JSON.parse(row.author));
    },
    tested(id: string, version: GraphRevision) {
      const saved = db.prepare('SELECT report FROM runtime.workflow_tests WHERE mode=? AND workflow_id=? AND revision=?')
        .pluck().get(mode, id, version.revision);
      if (typeof saved !== 'string') return null;
      const report = workflowTestReport.parse(JSON.parse(saved));
      return report.id === id && sameRevision(version, report.version) ? report : null;
    },
    forgetTest(id: string, version: GraphRevision) {
      if (!sameRevision(get(id, version.revision), version)) throw new Error('Wrong test version');
      db.prepare('DELETE FROM runtime.workflow_tests WHERE mode=? AND workflow_id=? AND revision=?').run(mode, id, version.revision);
    },
    recordTest(result: WorkflowTestReport) {
      const report = workflowTestReport.parse(result);
      if (!sameRevision(get(report.id, report.version.revision), report.version)) throw new Error('Wrong test version');
      db.prepare(`INSERT INTO runtime.workflow_tests(mode, workflow_id, revision, test_id, report) VALUES (?,?,?,?,?)
        ON CONFLICT(mode,workflow_id,revision) DO UPDATE SET test_id=excluded.test_id, report=excluded.report`)
        .run(mode, report.id, report.version.revision, report.testId, JSON.stringify(report));
    },
    ids() {
      const prefix = 'workflows/' + mode + '/';
      const known = db.prepare<[string], string>('SELECT DISTINCT workflow_id FROM runtime.workflow_changes WHERE mode=?').pluck().all(mode);
      const paths = db.prepare<[string], string>('SELECT path FROM config_index WHERE path LIKE ?').pluck().all(prefix + '%.json');
      return [...known, ...paths.map(path => path.slice(prefix.length, -5))].filter(id => editableWorkflowId.safeParse(id).success);
    },
    remember(item: VersionedWorkflow, actor: WorkflowActor, persist?: () => void) {
      const { graph, revision, digest } = versionedWorkflow.parse(item);
      const id = graph.id;
      const last = Math.max(latest(id)?.revision ?? 0, applied(id)?.revision ?? 0);
      if (revision !== last + 1) throw new Error('Concurrent version');
      if (persist) {
        // Commit intent separately: a successful rename can outlive a failed
        // SQLite commit. Only the exact file can reconcile this author.
        db.prepare('INSERT INTO runtime.workflow_writes VALUES(?,?,?,?,?)')
          .run(mode, id, revision, digest, JSON.stringify(workflowActor.parse(actor)));
        persist();
      }
      return db.transaction(() => {
        const stored = record(item, actor);
        if (persist) db.prepare('DELETE FROM runtime.workflow_writes WHERE mode=? AND workflow_id=?').run(mode, id);
        return stored;
      }).immediate();
    },
    reconcile(id: string, file?: { graph: VersionedWorkflow['graph']; digest: string; hash: string }) {
      const row = db.prepare<[string, string], { revision: number; digest: string; author: string }>(
        'SELECT revision,digest,author FROM runtime.workflow_writes WHERE mode=? AND workflow_id=?').get(mode, id);
      if (!row) return;
      db.transaction(() => {
        if (file?.graph.id === id && row.digest === file.digest && row.digest === file.hash) {
          record({ graph: file.graph, digest: row.digest, revision: row.revision }, workflowActor.parse(JSON.parse(row.author)));
        }
        db.prepare('DELETE FROM runtime.workflow_writes WHERE mode=? AND workflow_id=?').run(mode, id);
      }).immediate();
    },
    rebuild(item: VersionedWorkflow) {
      db.transaction(() => {
        const approved = applied(item.graph.id);
        if (!approved || !sameRevision(approved, item)) throw new Error('Missing approval');
        const exists = db.prepare(rows + ' AND revision=?').get(mode, item.graph.id, item.revision);
        if (!exists) record(item, { by: 'system', tool: 'rebuild' }, approved.status);
      }).immediate();
    },
    apply(id: string, version: GraphRevision, status: AppliedVersion['status']) {
      db.transaction(() => {
        const checked = graphRevision.parse(version);
        const current = get(id, checked.revision);
        if (!sameRevision(current, checked)) throw new Error('Revision mismatch');
        db.prepare(`INSERT INTO config_index(path,digest,status,revision) VALUES(?,?,?,?)
          ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,status=excluded.status,revision=excluded.revision`)
          .run(key(id), checked.digest, status, checked.revision);
        db.prepare("UPDATE runtime.workflow_changes SET status='inactive' WHERE mode=? AND workflow_id=? AND status='active' AND revision<>?")
          .run(mode, id, checked.revision);
        db.prepare('UPDATE runtime.workflow_changes SET status=? WHERE mode=? AND workflow_id=? AND revision=?')
          .run(status, mode, id, checked.revision);
      }).immediate();
    },
  };
}
