import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { digest, serverMemory, sourceKey, type ServerMemory, type SourceRef } from '@flow/shared';

type Row = { digest: string; status: string; revision: number; inventory: string | null; trusted: string | null };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const empty = () => serverMemory.parse({});

/**
 * MCP servers of one account (S8-06). The person confirms a declaration, not a file: `trust` keeps the digest they agreed to,
 * `config_index` keeps whether the server is on. A change of the declaration therefore closes it and its way back opens it.
 * An older version kept other rows under other keys; they stay as they are.
 */
export function serverRecords(db: Database.Database, mode: string, account: string) {
  const origin = 'trust/server/' + hash(mode + '/' + digest.parse(account)) + '/';
  const key = (path: string) => origin + sourceKey.parse(path);
  const select = db.prepare<[string, string], Row>(`SELECT c.digest,c.status,c.revision,c.inventory,t.digest AS trusted
    FROM config_index c LEFT JOIN trust t ON t.path=c.path WHERE c.origin=? AND c.path=?`);
  const audit = (action: string, path: string, fields: unknown[]) => db.prepare(
    "INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)").run(Date.now(), 'mcp.' + action, hash(key(path)), JSON.stringify(fields));

  function read(path: string) {
    const row = select.get(origin, key(path));
    if (!row) return;
    let memory: ServerMemory;
    // Written by another version: the server answers again when it is needed.
    try { memory = serverMemory.parse(JSON.parse(row.inventory ?? '{}')); } catch { memory = empty(); }
    return { revision: row.revision, digest: row.digest, memory, off: row.status === 'off',
      confirmed: row.trusted === row.digest, changed: row.trusted !== null && row.trusted !== row.digest };
  }
  /** The declarations as they are now. A file that is gone for a while keeps its record. */
  function observe(items: { path: string; digest: string }[]) {
    const news = items.filter(item => read(item.path)?.digest !== digest.parse(item.digest));
    if (!news.length) return;
    db.transaction(() => {
      for (const item of news) {
        const keys = read(item.path)?.memory.keys ?? {};
        // Its tools belonged to another address or command. A saved key is bound to its destination by its name.
        db.prepare(`INSERT INTO config_index(path,origin,digest,status,revision,inventory) VALUES(?,?,?,'pending',1,?)
          ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,revision=config_index.revision+1,inventory=excluded.inventory`)
          .run(key(item.path), origin, item.digest, JSON.stringify({ keys }));
      }
    }).immediate();
  }
  function change(ref: SourceRef, action: string, run: () => void) {
    db.transaction(() => {
      const row = read(ref.path);
      if (!row || row.digest !== ref.digest || row.revision !== ref.revision) throw new Error('Outdated server');
      run();
      audit(action, ref.path, [ref.digest, ref.revision]);
    }).immediate();
  }
  const trust = (path: string, value: string) => db.prepare(`INSERT INTO trust(path,digest,approved_at) VALUES(?,?,?)
    ON CONFLICT(path) DO UPDATE SET digest=excluded.digest,approved_at=excluded.approved_at`).run(key(path), value, Date.now());
  const status = (path: string, value: 'on' | 'off') => db.prepare('UPDATE config_index SET status=?,revision=revision+1 WHERE path=?').run(value, key(path));
  return {
    read, observe,
    /** The person agreed to exactly this declaration. */
    confirm: (ref: SourceRef) => { change(ref, 'connect', () => { trust(ref.path, ref.digest); status(ref.path, 'on'); }); },
    disable: (ref: SourceRef) => { change(ref, 'disable', () => { status(ref.path, 'off'); }); },
    /** Flow itself wrote the place for a key into the file: the agreement goes over to the new text. */
    carry: (ref: SourceRef, next: string) => { change(ref, 'key', () => {
      const confirmed = read(ref.path)!.confirmed;
      db.prepare('UPDATE config_index SET digest=?,revision=revision+1 WHERE path=?').run(digest.parse(next), key(ref.path));
      if (confirmed) trust(ref.path, next);
    }); },
    /** Facts about a server change nothing of what the person agreed to, so its version stays. */
    remember(path: string, value: string, update: (memory: ServerMemory) => Partial<ServerMemory>) {
      const row = read(path);
      if (!row || row.digest !== value) return;
      db.prepare('UPDATE config_index SET inventory=? WHERE path=? AND digest=?')
        .run(JSON.stringify(serverMemory.parse({ ...row.memory, ...update(row.memory) })), key(path), value);
    },
    forget(path: string) {
      db.transaction(() => {
        for (const table of ['trust', 'config_index']) db.prepare(`DELETE FROM ${table} WHERE path=?`).run(key(path));
        audit('remove', path, []);
      }).immediate();
    },
  };
}
export type ServerRecords = ReturnType<typeof serverRecords>;
