import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type Database from 'better-sqlite3';
import { localFolderId, maxLocalFolders } from '@flow/shared';

export interface LocalFolderRow { id: string; path: string; identity: string }
const identity = /^[0-9a-f]{64}$/;
const valid = (row: LocalFolderRow) => localFolderId.safeParse(row.id).success && isAbsolute(row.path) && row.path.length <= 4096 &&
  identity.test(row.identity);

/**
 * S7-10: the folders of repositories the person picked. Only the core writes them; the audit names the folder by its
 * id, not by its path, which holds the person's name.
 */
export function localFolderStore(db: Database.Database) {
  const audit = db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','repos.folder',?,?)");
  function list(): LocalFolderRow[] {
    return (db.prepare('SELECT id, path, identity FROM local_folders ORDER BY added_at, id').all() as LocalFolderRow[]).filter(valid);
  }
  return {
    list,
    get(id: string) {
      const row = db.prepare('SELECT id, path, identity FROM local_folders WHERE id=?').get(localFolderId.parse(id)) as LocalFolderRow | undefined;
      return row && valid(row) ? row : undefined;
    },
    /** A new folder, or the reason it is not one: the same path is there already, or there are as many as allowed. */
    add(path: string, digest: string): { id: string } | { refused: 'duplicate' | 'limit' } {
      if (!isAbsolute(path) || path.length > 4096 || !identity.test(digest)) throw new Error('Invalid folder');
      return db.transaction(() => {
        if (db.prepare('SELECT 1 FROM local_folders WHERE path=? OR identity=?').get(path, digest)) return { refused: 'duplicate' as const };
        if ((db.prepare('SELECT count(*) FROM local_folders').pluck().get() as number) >= maxLocalFolders) return { refused: 'limit' as const };
        const id = randomUUID();
        db.prepare('INSERT INTO local_folders(id,path,identity,added_at) VALUES(?,?,?,?)').run(id, path, digest, Date.now());
        audit.run(Date.now(), id, JSON.stringify(['added']));
        return { id };
      }).immediate();
    },
    remove(id: string) {
      db.transaction(() => {
        // Its repositories' settings go with it; one with Flow's branches keeps the folder (S7-11).
        if (db.prepare('SELECT 1 FROM local_branches b JOIN local_repositories r ON r.id=b.repository WHERE r.folder=?').get(id)) throw new Error('Folder has branches');
        db.prepare('DELETE FROM local_repositories WHERE folder=?').run(localFolderId.parse(id));
        if (db.prepare('DELETE FROM local_folders WHERE id=?').run(localFolderId.parse(id)).changes) audit.run(Date.now(), id, JSON.stringify(['removed']));
      }).immediate();
    },
  };
}
export type LocalFolderStore = ReturnType<typeof localFolderStore>;
