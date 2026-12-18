import type Database from 'better-sqlite3';
import type { IndexedLog, LogIndex, LogOffset } from '@flow/shared';

// Only cleaned text and file-relative locations enter runtime.db. A hit is a hint,
// never permission to read a path. The logger verifies each line again on disk.
export function logIndex(db: Database.Database): LogIndex {
  function fresh(source: string, stamp: string) {
    return !!db.prepare(`SELECT 1 FROM runtime.log_sources f
      WHERE source=? AND stamp=? AND (last_row IS NULL OR EXISTS (
      SELECT 1 FROM runtime.log_index i WHERE i.rowid=f.last_row AND i.source=f.source))`).get(source, stamp);
  }
  function drop(source: string) {
    db.prepare('DELETE FROM runtime.log_index WHERE source=?').run(source);
    db.prepare('DELETE FROM runtime.log_sources WHERE source=?').run(source);
  }
  function insert(source: string, stamp: string, lines: IndexedLog[]) {
    const statement = db.prepare('INSERT INTO runtime.log_index(source,offset_bytes,digest,msg) VALUES (?,?,?,?)');
    let last: number | bigint | null = null;
    for (const line of lines) {
      last = statement.run(source, line.offset, line.digest, line.text.toLowerCase()).lastInsertRowid;
    }
    db.prepare(`INSERT INTO runtime.log_sources(source,stamp,last_row) VALUES (?,?,?)
      ON CONFLICT(source) DO UPDATE SET stamp=excluded.stamp,last_row=excluded.last_row`).run(source, stamp, last);
  }
  return {
    fresh,
    replace: db.transaction((source: string, stamp: string, rows: IndexedLog[]) => {
      if (db.prepare('SELECT 1 FROM runtime.log_sources WHERE source=?').get(source)) drop(source);
      insert(source, stamp, rows);
    }),
    append: db.transaction((source: string, previous: string | undefined, stamp: string, line: IndexedLog) => {
      if (previous && !fresh(source, previous)) return; // Re-read the complete file on the next scan.
      if (!previous && db.prepare('SELECT 1 FROM runtime.log_sources WHERE source=?').get(source)) drop(source);
      insert(source, stamp, [line]);
    }),
    keep: db.transaction((sources: Set<string>) => {
      for (const { source } of db.prepare<[], { source: string }>('SELECT source FROM runtime.log_sources').all()) {
        if (!sources.has(source)) drop(source);
      }
    }),
    matches(source, text) {
      // Quoting the whole phrase prevents FTS operators and wildcards from changing the query.
      const literal = '"' + text.toLowerCase().replaceAll('"', '""') + '"';
      return db.prepare<[string, string], LogOffset>(`SELECT offset_bytes AS offset, digest FROM runtime.log_index
        WHERE log_index MATCH ? AND source=? ORDER BY offset_bytes DESC`).all(literal, source);
    },
  };
}
