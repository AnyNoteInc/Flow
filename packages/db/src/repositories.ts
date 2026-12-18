import type Database from 'better-sqlite3';
import { runId, rootDigest, workspaceLocation, repositoryRecord, repositoryBinding, repositoryConfig, workflowKey, type RepositoryBinding, type RepositoryConfig } from '@flow/shared';

type Row = { id: string; remote: string; default_branch: string; perimeter: number; enabled: number; revision: number; details: string };
export function repositoryStore(db: Database.Database) {
  function parse(row: Row) {
    return repositoryRecord.parse({ ...JSON.parse(row.details), id: row.id, remote: row.remote, defaultBranch: row.default_branch,
      enabled: !!row.enabled, perimeter: !!row.perimeter, revision: row.revision });
  }
  function list() {
    return db.prepare<[], Row>('SELECT * FROM repos WHERE details IS NOT NULL ORDER BY id').all().map(parse);
  }
  function get(id: string) {
    if (!workflowKey.safeParse(id).success) return;
    const row = db.prepare<[string], Row>('SELECT * FROM repos WHERE details IS NOT NULL AND id=?').get(workflowKey.parse(id));
    return row && parse(row);
  }
  function save(input: RepositoryConfig, expected: number | null, epoch: number) {
    const { id, remote, defaultBranch, enabled, perimeter, ...details } = repositoryConfig.parse(input);
    return db.transaction(() => {
      const current = get(id);
      if (epoch !== db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get() ||
        expected !== (current?.revision ?? null) || (!current && list().length >= 100) ||
        db.prepare('SELECT 1 FROM repos WHERE id<>? AND remote=? COLLATE NOCASE').get(id, remote))
        throw new Error('Conflicting repository');
      const revision = (expected ?? 0) + 1;
      const values = [remote, defaultBranch, Number(enabled), Number(perimeter), JSON.stringify(details), revision, id];
      const saved = current ? db.prepare('UPDATE repos SET remote=?,default_branch=?,enabled=?,perimeter=?,details=?,revision=? WHERE id=? AND revision=?')
        .run(...values, expected) : db.prepare('INSERT INTO repos(remote,default_branch,enabled,perimeter,details,revision,id) VALUES(?,?,?,?,?,?,?)')
        .run(...values);
      if (!saved.changes) throw new Error('Stale project');
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(Date.now(), current ? 'repo.update' : 'repo.add', id, JSON.stringify([revision, perimeter, enabled]));
      return get(id)!;
    }).immediate();
  }
  function binding(id: string, workspace: RepositoryBinding['workspace'], source: RepositoryBinding['source']) {
    const row = db.prepare('SELECT identity,metadata,commit_id AS hash,pending FROM project_roots WHERE repo_id=? AND workspace=? AND source=?')
      .get(workflowKey.parse(id), workspace, source) as { identity: string; metadata: string; hash: string; pending: string | null } | undefined;
    if (row) return { ...repositoryBinding.parse({ id, workspace, source, identity: row.identity, metadata: row.metadata, commit: row.hash }),
      pending: runId.nullable().parse(row.pending) };
  }
  function beginBinding(value: RepositoryBinding, run: string) {
    const { id, workspace, source, identity, metadata, commit } = repositoryBinding.parse(value);
    if (!get(id)) throw new Error('Repository not registered');
    db.prepare('INSERT INTO project_roots(repo_id,workspace,source,identity,metadata,commit_id,pending) VALUES(?,?,?,?,?,?,?)')
      .run(id, workspace, source, identity, metadata, commit, runId.parse(run));
  }
  function bind(value: RepositoryBinding) {
    const { id, workspace, source, identity, metadata, commit } = repositoryBinding.parse(value);
    if (!db.prepare(`UPDATE project_roots SET pending=NULL
      WHERE repo_id=? AND workspace=? AND source=? AND identity=? AND metadata=? AND commit_id=? AND pending IS NOT NULL`)
      .run(id, workspace, source, identity, metadata, commit).changes) throw new Error('Changed project intent');
  }
  function reserve(id: string, workspace: RepositoryBinding['workspace'], identity: string) {
    db.prepare('INSERT INTO runtime.project_slots(run_id,workspace,identity) VALUES(?,?,?)')
      .run(runId.parse(id), workspaceLocation.parse(workspace), rootDigest.parse(identity));
  }
  function seal(id: string, before: string, after: string) {
    if (!db.prepare('UPDATE runtime.project_slots SET identity=? WHERE run_id=? AND identity=?')
      .run(rootDigest.parse(after), runId.parse(id), rootDigest.parse(before)).changes) throw new Error('Expired project slot');
  }
  function stranded() {
    return db.prepare<[], { run: string; workspace: string; identity: string }>('SELECT run_id AS run,workspace,identity FROM runtime.project_slots')
      .all().map(row => ({ run: runId.parse(row.run), workspace: workspaceLocation.parse(row.workspace), identity: rootDigest.parse(row.identity) }));
  }
  function release(id: string) {
    db.prepare('DELETE FROM runtime.project_slots WHERE run_id=?').run(runId.parse(id));
  }
  return { list, get, save, binding, beginBinding, bind, reserve, seal, stranded, release };
}
