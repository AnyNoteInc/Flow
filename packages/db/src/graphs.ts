import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  appliedVersion, describeGraphChanges, Refusal, editableWorkflowId, graphRevision, sameRevision, versionedWorkflow, workflowActor,
  workflowTestReport, type WorkflowTestReport, workflowChange, type AppliedVersion, type ExecutionMode, type GraphRevision, type VersionedWorkflow, type WorkflowActor,
} from '@flow/shared';

/** Drafts saved while a person edits are one version for this long. */
const savingSpan = 10 * 60_000;
type Row = { id: string; saving_since: number | null; document: string; revision: number; digest: string; status: string; ts: number; author: string; summary: string };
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
  /** The last draft, while automatic saves may still go over it: no check of it began, and no run or card names it. */
  function open(id: string, now: number) {
    const row = db.prepare<[string, string], Row>(rows + ' ORDER BY revision DESC LIMIT 1').get(mode, id);
    if (!row || row.status !== 'draft' || row.saving_since === null || now - row.saving_since >= savingSpan || now < row.saving_since) return;
    const used = db.prepare(`SELECT 1 FROM runtime.runs WHERE workflow_id=@id AND graph_digest=@digest
      UNION ALL SELECT 1 FROM runtime.inbox_items WHERE mode=@mode AND workflow_id=@id AND instr(content,@digest)`)
      .get({ mode, id, digest: row.digest });
    return used ? undefined : row.revision;
  }
  function record(item: VersionedWorkflow, source: WorkflowActor, status: 'draft' | AppliedVersion['status'] = 'draft') {
    const { revision, graph, digest } = versionedWorkflow.parse(item);
    const actor = workflowActor.parse(source);
    const now = Date.now();
    const same = db.prepare<[string, string, number], Row>(rows + ' AND revision=?').get(mode, graph.id, revision);
    const row = db.prepare<[string, string, number], Row>(rows + ' AND revision<? ORDER BY revision DESC LIMIT 1').get(mode, graph.id, revision);
    const summary = describeGraphChanges(row && parse(row).graph, graph).join(' · ').slice(0, 500) || 'Версия восстановлена';
    if (same) {
      if (same.saving_since === null) throw new Refusal('CONFLICT');
      db.prepare('UPDATE runtime.workflow_changes SET ts=?,digest=?,document=?,summary=? WHERE id=?')
        .run(now, digest, JSON.stringify(graph), summary, same.id);
      return item;
    }
    db.prepare(`INSERT INTO runtime.workflow_changes
      (id,mode,workflow_id,revision,status,ts,digest,author,document,summary,saving_since) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), mode, graph.id, revision, status, now, digest, JSON.stringify(actor), JSON.stringify(graph), summary,
        actor.tool === 'autosave' ? now : null);
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(now, actor.by, 'workflow.' + actor.tool, graph.id, JSON.stringify([revision, digest]));
    return item;
  }
  /** The number a new draft gets: the next one, or for an automatic save the draft it goes over. */
  function next(id: string, actor: WorkflowActor) {
    const written = actor.tool === 'autosave' ? open(id, Date.now()) : undefined;
    return written ?? Math.max(latest(id)?.revision ?? 0, applied(id)?.revision ?? 0) + 1;
  }
  /** Why the history of a process cannot be removed (S8-11): it was published, or a run refers to it. */
  function kept(id: string): 'published' | 'runs' | undefined {
    if (applied(id) || db.prepare(`SELECT 1 FROM runtime.inbox_items i LEFT JOIN runtime.workflow_deployments d ON d.item_id=i.id
      WHERE i.mode=? AND i.workflow_id=? AND i.run_id IS NULL AND i.status='approved' AND coalesce(d.stage,'approved')<>'blocked'`).get(mode, id)) return 'published';
    return db.prepare('SELECT 1 FROM runtime.runs WHERE mode=? AND workflow_id=?').get(mode, id) ? 'runs' : undefined;
  }
  return {
    mode,
    applied, latest, history, get, next, kept,
    /** Whether anything still speaks of this id: a new process never takes the name of an old one. */
    known: (id: string) => !!applied(id) || !!db.prepare(`SELECT 1 FROM runtime.workflow_changes WHERE workflow_id=@id
      UNION ALL SELECT 1 FROM runtime.inbox_items WHERE workflow_id=@id UNION ALL SELECT 1 FROM runtime.runs WHERE workflow_id=@id`).get({ id }),
    /** The versions and checks of a draft whose file is already gone. */
    remove(raw: string) {
      const id = editableWorkflowId.parse(raw);
      db.transaction(() => {
        if (kept(id)) throw new Refusal('CONFLICT');
        for (const table of ['workflow_tests', 'workflow_writes', 'workflow_changes'])
          db.prepare('DELETE FROM runtime.' + table + ' WHERE mode=? AND workflow_id=?').run(mode, id);
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','workflow.removed',?,'[]')").run(Date.now(), id);
      }).immediate();
    },
    author(id: string, revision: number) {
      const row = db.prepare<[string, string, number], Row>(rows + ' AND revision=?').get(mode, id, revision);
      if (!row) throw new Error('Missing author');
      return workflowActor.parse(JSON.parse(row.author));
    },
    /**
     * Who first wrote what this version still has: an address the person typed stays theirs after an agent changes another
     * step, and one an agent wrote stays the agent's after the person renames the process (S8-10). A copy and a restored version write
     * nothing themselves: the author is whoever wrote it there. Undefined when that is not known any more.
     */
    writer(id: string, revision: number, has: (graph: VersionedWorkflow['graph']) => boolean): WorkflowActor | undefined {
      let first: WorkflowActor | undefined, restored = false;
      for (const row of db.prepare<[string, string, number], Row>(rows + ' AND revision<=? ORDER BY revision DESC').all(mode, id, revision)) {
        if (has(parse(row).graph)) { first = workflowActor.parse(JSON.parse(row.author)); restored = ['restore', 'workflow_restore'].includes(first.tool); } else if (!restored) break;
      }
      if (first?.tool === 'copy') return first.source && this.writer(first.source.id, first.source.revision, has);
      return restored ? undefined : first;
    },
    tested(id: string, version: GraphRevision) {
      const saved = db.prepare('SELECT report FROM runtime.workflow_tests WHERE mode=? AND workflow_id=? AND revision=?')
        .pluck().get(mode, id, version.revision);
      if (typeof saved !== 'string') return null;
      const report = workflowTestReport.parse(JSON.parse(saved));
      return report.id === id && sameRevision(version, report.version) ? report : null;
    },
    /** The last report of the version is void, and no automatic save goes over it any more, whatever the check shows. */
    startTest(id: string, version: GraphRevision) {
      if (!sameRevision(get(id, version.revision), version)) throw new Error('Wrong test version');
      db.transaction(() => {
        db.prepare('DELETE FROM runtime.workflow_tests WHERE mode=? AND workflow_id=? AND revision=?').run(mode, id, version.revision);
        db.prepare('UPDATE runtime.workflow_changes SET saving_since=NULL WHERE mode=? AND workflow_id=? AND revision=?').run(mode, id, version.revision);
      }).immediate();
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
      if (revision !== next(id, actor)) throw new Refusal('CONFLICT');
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
