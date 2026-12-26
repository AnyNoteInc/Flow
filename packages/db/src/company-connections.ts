import type Database from 'better-sqlite3';
import { companyConnection, companyConnectionView, referenceName, retiredConnections, type CompanyConnectionView, type RetiredKind, type ServiceConnection } from '@flow/shared';

type Row = { name: string; kind: string; document: string; revision: number; updated_at: number };

/** Kinds «Поток» no longer has (S8-03). Their rows are never parsed: they wait for retired-connections.ts of the core to clear their secrets. */
const retired = "('" + Object.keys(retiredConnections).join("','") + "')";
// S6-17.1: documents of company connections. They hold only ${secret:company.…} references;
// the core keeps the values in the OS keychain.
export function companyConnectionStore(db: Database.Database) {
  const audit = db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)");
  function parse(row: Row): CompanyConnectionView {
    const connection = companyConnection.parse(JSON.parse(row.document));
    if (connection.name !== row.name || connection.kind !== row.kind) throw new Error('Corrupt connection');
    return companyConnectionView.parse({ connection, revision: row.revision, updatedAt: new Date(row.updated_at).toISOString() });
  }
  function list() {
    return db.prepare<[], Row>('SELECT * FROM company_connections WHERE kind NOT IN ' + retired + ' ORDER BY name').all().map(parse);
  }
  function get(name: string) {
    if (!referenceName.safeParse(name).success) return;
    const row = db.prepare<[string], Row>('SELECT * FROM company_connections WHERE name=? AND kind NOT IN ' + retired).get(name);
    return row && parse(row);
  }
  function save(input: ServiceConnection, expected: number | null) {
    const connection = companyConnection.parse(input);
    return db.transaction(() => {
      const current = get(connection.name);
      if (expected !== (current?.revision ?? null) || (current && current.connection.kind !== connection.kind)) throw new Error('Stale connection');
      if (!current && (db.prepare('SELECT count(*) FROM company_connections').pluck().get() as number) >= 64) throw new Error('Too many connections');
      const revision = (expected ?? 0) + 1, now = Date.now();
      const saved = current
        ? db.prepare('UPDATE company_connections SET document=?,revision=?,updated_at=? WHERE name=? AND revision=?')
          .run(JSON.stringify(connection), revision, now, connection.name, expected)
        : db.prepare('INSERT INTO company_connections(name,kind,document,revision,updated_at) VALUES(?,?,?,?,?)')
          .run(connection.name, connection.kind, JSON.stringify(connection), revision, now);
      if (!saved.changes) throw new Error('Stale connection');
      audit.run(now, current ? 'company.connection.update' : 'company.connection.add', connection.name, JSON.stringify([connection.kind, revision]));
      return get(connection.name)!;
    }).immediate();
  }
  function remove(name: string, expected: number) {
    return db.transaction(() => {
      const current = get(referenceName.parse(name));
      if (!current || !db.prepare('DELETE FROM company_connections WHERE name=? AND revision=?').run(name, expected).changes)
        throw new Error('Stale connection');
      audit.run(Date.now(), 'company.connection.remove', name, JSON.stringify([current.connection.kind, expected]));
      return current;
    }).immediate();
  }
  return {
    list, get, save, remove,
    retired: () => db.prepare<[], { name: string; kind: RetiredKind }>('SELECT name,kind FROM company_connections WHERE kind IN ' + retired + ' ORDER BY name').all(),
    /** Only after the keychain has let the secrets of this connection go: the row is the one place that names them. */
    retire(name: string) {
      db.transaction(() => {
        if (db.prepare('DELETE FROM company_connections WHERE name=? AND kind IN ' + retired).run(name).changes)
          db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','company.connection.retire',?,'[]')").run(Date.now(), name);
      }).immediate();
    },
  };
}
