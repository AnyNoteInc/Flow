import { createHash } from 'node:crypto';
import { memoryInbox } from './memory-inbox.js';
import type Database from 'better-sqlite3';
import {
  defaultProcessMemory, digest, indexedMemory, memoryDocument, memoryId, memoryRef, type MemoryRef, memoryUsage,
  processMemorySettings, runId, scopeName, type ExecutionMode, type MemoryDocument, type MemoryUsage, type ProcessMemorySettings,
} from '@flow/shared';

const stamp = (entry: unknown) => createHash('sha256').update(JSON.stringify(entry)).digest('hex');
interface Row { entry: string; revision: string; used: number | null }
function indexed(row: Row) {
  return indexedMemory.parse({ entry: JSON.parse(row.entry), revision: row.revision,
    lastUsed: row.used === null ? null : new Date(row.used).toISOString() });
}

export function processMemoryStore(db: Database.Database, mode: ExecutionMode) {
  // Bind an account only in trusted core code. Every query, including usage
  // and FTS joins, is partitioned by both account and execution mode.
  return (identity: string | undefined) => {
    const owner = digest.parse(identity);
    const where = 'owner=? AND mode=?';
    const select = `SELECT e.entry, e.revision,
      (SELECT max(ts) FROM runtime.memory_usage u WHERE u.owner=e.owner AND u.mode=e.mode AND u.id=e.id AND u.stamp=e.stamp) AS used
      FROM runtime.memory_entries e `;
    const filter = ' WHERE e.owner=? AND e.mode=?';
    function bound() {
      return !!db.prepare('SELECT 1 FROM memory_library WHERE ' + where).get(owner, mode);
    }
    function claim() {
      db.prepare('INSERT OR IGNORE INTO memory_library VALUES(1,?,?,?)').run(owner, mode, Date.now());
      if (!bound()) throw new Error('Профиль памяти принадлежит другому пользователю.');
    }
    function settings() {
      const raw = db.prepare('SELECT value FROM memory_settings WHERE ' + where).pluck().get(owner, mode);
      return processMemorySettings.parse(typeof raw === 'string' ? JSON.parse(raw) : defaultProcessMemory);
    }
    function configure(input: ProcessMemorySettings) {
      const value = processMemorySettings.parse(input);
      db.transaction(() => {
        db.prepare(`INSERT INTO memory_settings VALUES(?,?,?,?) ON CONFLICT(owner,mode)
          DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
          .run(owner, mode, JSON.stringify(value), Date.now());
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','memory.settings','processes','[]')")
          .run(Date.now());
      }).immediate();
      return value;
    }
    function rebuild(raw: MemoryDocument[]) {
      const documents = raw.map(doc => memoryDocument.parse(doc));
      if (new Set(documents.map(doc => scopeName(doc.scope))).size !== documents.length)
        throw new Error('Duplicate memory scope');
      db.transaction(() => {
        db.prepare('DELETE FROM runtime.memory_index WHERE rowid IN (SELECT row_id FROM runtime.memory_entries WHERE ' +
          where + ')').run(owner, mode);
        db.prepare('DELETE FROM runtime.memory_entries WHERE ' + where).run(owner, mode);
        const insert = db.prepare('INSERT INTO runtime.memory_entries(owner,mode,id,scope,revision,entry,stamp) VALUES(?,?,?,?,?,?,?)');
        const index = db.prepare('INSERT INTO runtime.memory_index(rowid,content) VALUES(?,?)');
        for (const doc of documents) for (const entry of doc.entries) {
          const row = insert.run(owner, mode, entry.id, scopeName(doc.scope), doc.revision, JSON.stringify(entry), stamp(entry));
          index.run(row.lastInsertRowid, entry.text);
        }
      }).immediate();
    }
    function get(id: string) {
      const row = db.prepare<[string, string, string], Row>(select + filter + ' AND e.id=?')
        .get(owner, mode, memoryId.parse(id));
      if (!row) throw new Error('Запись памяти недоступна.');
      return indexed(row);
    }
    function list(query = '') {
      if (typeof query !== 'string' || query.length > 240) throw new Error('Invalid memory query');
      const words = query.match(/[\p{L}\p{N}]+/gu);
      if (query.trim() && !words?.length) return [];
      const term = words?.slice(0, 16).map(word => '"' + word + '"*').join(' AND ');
      return db.prepare<unknown[], Row>(select + (term ? 'JOIN runtime.memory_index f ON f.rowid=e.row_id' : '') +
        filter + (term ? ' AND f.content MATCH ?' : '') + ' ORDER BY e.scope,e.id')
        .all(owner, mode, ...term ? [term] : []).map(indexed);
    }
    function capture(refs: MemoryRef[]) {
      const captured = refs.map(ref => {
        const { id, revision } = memoryRef.parse(ref);
        const item = get(id);
        if (item.revision !== revision) throw new Error('Устаревшая запись памяти.');
        return { id, revision, fingerprint: stamp(item.entry) };
      });
      return (run: string, thread: string) => db.transaction(() => {
        const insert = db.prepare('INSERT OR IGNORE INTO runtime.memory_usage VALUES(?,?,?,?,?,?,?,?)');
        for (const { id, revision, fingerprint } of captured)
          insert.run(owner, mode, id, revision, runId.parse(thread), runId.parse(run), Date.now(), fingerprint);
      }).immediate();
    }
    function record(input: MemoryUsage[]) {
      db.transaction(() => {
        for (const raw of input) {
          const { id, revision, run, thread } = memoryUsage.parse(raw);
          capture([{ id, revision }])(run, thread);
        }
      }).immediate();
    }
    function usedEntries(run: string) {
      return db.prepare<[string, string, string], Row>(select + filter + ` AND EXISTS(
        SELECT 1 FROM runtime.memory_usage u WHERE u.owner=e.owner AND u.mode=e.mode
          AND u.id=e.id AND u.stamp=e.stamp AND u.run_id=?) ORDER BY e.id LIMIT 100`)
        .all(owner, mode, runId.parse(run)).map(indexed);
    }

    function used(run: string) {
      return db.prepare('SELECT DISTINCT id FROM runtime.memory_usage WHERE ' + where + ' AND run_id=? ORDER BY id')
        .pluck().all(owner, mode, runId.parse(run)).map(value => memoryId.parse(value));
    }
    return { inbox: memoryInbox(db, owner, mode), bound, claim, settings, configure, rebuild, get, list, capture, record, used, usedEntries };
  };
}
