import type Database from 'better-sqlite3';
import { retiredConnections, type RetiredKind } from '@flow/shared';

const kinds = "('" + Object.keys(retiredConnections).join("','") + "')";
/**
 * Connections of an older «Поток» (S8-03, S8-04). Their documents are never parsed: a row stays only until retired-connections.ts
 * of the core has cleared the secrets it names.
 */
export function retiredConnectionStore(db: Database.Database) {
  return {
    list: () => db.prepare<[], { name: string; kind: RetiredKind }>('SELECT name,kind FROM company_connections WHERE kind IN ' + kinds + ' ORDER BY name').all(),
    /** Only after the keychain has let the secrets of this connection go: the row is the one place that names them. */
    remove(name: string) {
      db.transaction(() => {
        if (db.prepare('DELETE FROM company_connections WHERE name=? AND kind IN ' + kinds).run(name).changes)
          db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','company.connection.retire',?,'[]')").run(Date.now(), name);
      }).immediate();
    },
  };
}
