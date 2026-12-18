import type Database from 'better-sqlite3';
import { repositoryRecord, repositoryConfig, workflowKey, type RepositoryConfig } from '@flow/shared';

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
  return { list, get, save };
}
