import { createHash } from 'node:crypto';
import { memoryInbox } from './memory-inbox.js';
import type Database from 'better-sqlite3';
import {
  defaultProcessMemory, digest, indexedMemory, memoryAreaNames, memoryDocument, memoryId, memoryScope, type MemoryScope, memoryRef, type MemoryRef, memoryUsage,
  memoryPreferences, processMemorySettings, relevance, runId, scopeName, searchable, searchTerms, type ExecutionMode, type MemoryDocument, type MemoryEntry, type MemoryUsage, type ProcessMemorySettings,
} from '@flow/shared';

const stamp = ({ id, text, scope, source }: MemoryEntry) =>
  createHash('sha256').update(JSON.stringify({ id, text, scope, source })).digest('hex');
interface Row { entry: string; revision: string; lastRun: string | null; used: number | null }
function indexed(row: Row) {
  return indexedMemory.parse({ entry: JSON.parse(row.entry), revision: row.revision, lastRun: row.lastRun,
    lastUsed: row.used === null ? null : new Date(row.used).toISOString() });
}

export function processMemoryStore(db: Database.Database, mode: ExecutionMode) {
  // Bind an account only in trusted core code. Every query, including usage
  // and FTS joins, is partitioned by both account and execution mode.
  return (identity: string | undefined) => {
    const owner = digest.parse(identity);
    const where = 'owner=? AND mode=?';
    const columns = `SELECT e.entry, e.revision,
      (SELECT max(ts) FROM runtime.memory_usage u WHERE u.owner=e.owner AND u.mode=e.mode AND u.id=e.id AND u.stamp=e.stamp) AS used,
      (SELECT run_id FROM runtime.memory_usage u WHERE u.owner=e.owner AND u.mode=e.mode AND u.id=e.id AND u.stamp=e.stamp
        ORDER BY ts DESC,rowid DESC LIMIT 1) AS lastRun`;
    const from = ' FROM runtime.memory_entries e ';
    const select = columns + from;
    const filter = ' WHERE e.owner=? AND e.mode=?';
    function bound() {
      return !!db.prepare('SELECT 1 FROM memory_library WHERE ' + where).get(owner, mode);
    }
    function claim() {
      db.prepare('INSERT OR IGNORE INTO memory_library VALUES(1,?,?,?)').run(owner, mode, Date.now());
      if (!bound()) throw new Error('Профиль памяти принадлежит другому пользователю.');
    }
    function preferences() {
      const row = db.prepare<[string, string], { value: string; revision: number }>(
        'SELECT value, updated_at AS revision FROM memory_settings WHERE ' + where).get(owner, mode);
      return memoryPreferences.parse({ value: row ? JSON.parse(row.value) : defaultProcessMemory, revision: row?.revision ?? 0 });
    }
    function settings() { return preferences().value; }
    function configure(input: ProcessMemorySettings, expected?: number) {
      const value = processMemorySettings.parse(input);
      db.transaction(() => {
        const { revision } = preferences();
        if (expected !== undefined && revision !== expected) throw new Error('Memory settings changed');
        db.prepare(`INSERT INTO memory_settings VALUES(?,?,?,?) ON CONFLICT(owner,mode)
          DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
          .run(owner, mode, JSON.stringify(value), Math.max(Date.now(), revision + 1));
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
        // The first local version hashed the whole entry. Carry over only
        // exact old receipts, never a matching ID with different contents.
        const legacy = db.prepare<[string, string], { id: string; entry: string; stamp: string | null }>(
          'SELECT id,entry,stamp FROM runtime.memory_entries WHERE ' + where).all(owner, mode);
        const upgrade = db.prepare('UPDATE runtime.memory_usage SET stamp=? WHERE ' + where + ' AND id=? AND stamp=?');
        for (const row of legacy) if (row.stamp && createHash('sha256').update(row.entry).digest('hex') === row.stamp) {
          upgrade.run(stamp(JSON.parse(row.entry)), owner, mode, row.id, row.stamp);
        }
        db.prepare('DELETE FROM runtime.memory_index WHERE rowid IN (SELECT row_id FROM runtime.memory_entries WHERE ' +
          where + ')').run(owner, mode);
        db.prepare('DELETE FROM runtime.memory_entries WHERE ' + where).run(owner, mode);
        const insert = db.prepare('INSERT INTO runtime.memory_entries(owner,mode,id,scope,revision,entry,stamp) VALUES(?,?,?,?,?,?,?)');
        const index = db.prepare('INSERT INTO runtime.memory_index(rowid,content) VALUES(?,?)');
        for (const doc of documents) for (const entry of doc.entries) {
          const row = insert.run(owner, mode, entry.id, scopeName(doc.scope), doc.revision, JSON.stringify(entry), stamp(entry));
          const { scope } = doc;
          index.run(row.lastInsertRowid, searchable([memoryAreaNames[scope.kind], 'key' in scope ? scope.key : '', doc.title, entry.text].join(' ')));
        }
      }).immediate();
    }
    function get(id: string) {
      const row = db.prepare<[string, string, string], Row>(select + filter + ' AND e.id=?')
        .get(owner, mode, memoryId.parse(id));
      if (!row) throw new Error('Запись памяти недоступна.');
      return indexed(row);
    }
    // Without a query the pinned notes come first, then the newest. Notes of one save keep their order in the file.
    function list(query = '', { kind, key }: { kind?: MemoryScope['kind']; key?: string } = {}) {
      if (typeof query !== 'string' || query.length > 240) throw new Error('Invalid memory query');
      const terms = searchTerms(query);
      if (query.trim() && !terms.length) return [];
      const area = !kind ? [] : key ? [kind + ':' + key, ''] : [kind, kind + ':%'];
      const narrowed = filter + (area.length ? ' AND (e.scope=? OR e.scope LIKE ?)' : '');
      if (!terms.length) return db.prepare<unknown[], Row>(select + narrowed +
        " ORDER BY json_extract(e.entry,'$.pinned') DESC,json_extract(e.entry,'$.confirmedAt') DESC,e.row_id")
        .all(owner, mode, ...area).map(indexed);
      const rows = db.prepare<unknown[], Row & { content: string }>(columns + ',f.content' + from +
        'JOIN runtime.memory_index f ON f.rowid=e.row_id' + narrowed + ' AND f.content MATCH ? ORDER BY e.row_id')
        .all(owner, mode, ...area, terms.map(({ stem }) => '"' + stem + '"*').join(' OR '));
      const scores = relevance(rows.map(row => row.content), terms);
      return rows.map((row, i) => ({ item: indexed(row), score: scores[i]! }))
        .sort((a, b) => b.score - a.score || Date.parse(b.item.entry.confirmedAt) - Date.parse(a.item.entry.confirmedAt))
        .map(({ item }) => item);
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
    function audit(action: string, id: string, revision: string) {
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)")
        .run(Date.now(), 'memory.' + action, id, JSON.stringify([revision]));
    }
    /** The person's own notes, written in the same moment: no request to answer, one line per note in the history. */
    function added(ids: string[], revision: string) {
      db.transaction(() => { for (const id of ids) audit('added', memoryId.parse(id), digest.parse(revision)); }).immediate();
    }
    function beginChange(action: 'update' | 'forget', id: string, scope: MemoryScope, previous: string, expected: string) {
      db.transaction(() => {
        db.prepare('INSERT INTO runtime.memory_changes VALUES(?,?,?,?,?,?,?)')
          .run(owner, mode, memoryId.parse(id), JSON.stringify(memoryScope.parse(scope)), action,
            digest.parse(previous), digest.parse(expected));
        audit(action + '.requested', id, expected);
      }).immediate();
    }
    function recoverChanges(readRevision: (area: MemoryScope) => string | null) {
      type Change = { id: string; scope: string; action: string; expected: string };
      const rows = db.prepare<[string, string], Change>('SELECT * FROM runtime.memory_changes WHERE ' + where).all(owner, mode);
      for (const row of rows) {
        let revision;
        try { revision = readRevision(memoryScope.parse(JSON.parse(row.scope))); }
        catch { continue; } // Retry once an unavailable area can be checked.
        db.transaction(() => {
          db.prepare('DELETE FROM runtime.memory_changes WHERE ' + where + ' AND id=?').run(owner, mode, row.id);
          audit(row.action + (row.expected === revision ? '' : '.conflict'), memoryId.parse(row.id), digest.parse(row.expected));
        }).immediate();
      }
    }

    const inbox = memoryInbox(db, owner, mode, preferences);
    function cleanupDue(schedule: string, first: () => number) {
      if (!bound()) throw new Error('Different memory owner');
      const planned = db.prepare<[string, string], { schedule: string; nextAt: number }>(
        'SELECT schedule,next_at AS nextAt FROM runtime.memory_cleanup WHERE ' + where).get(owner, mode);
      if (planned?.schedule === schedule) return planned.nextAt;
      const next = first();
      if (!Number.isSafeInteger(next) || next < 0) throw new Error('Bad cleanup date');
      db.prepare(`INSERT INTO runtime.memory_cleanup(owner,mode,schedule,next_at) VALUES(?,?,?,?)
        ON CONFLICT(owner,mode) DO UPDATE SET schedule=excluded.schedule,next_at=excluded.next_at`)
        .run(owner, mode, schedule, next);
      return next;
    }
    function completeCleanup(schedule: string, due: number, next: number, items: Parameters<typeof inbox.propose>[0][]) {
      return db.transaction(() => {
        if (!bound() || !Number.isSafeInteger(next) || due < 1 || next <= due) throw new Error('Unexpected cleanup date');
        const result = db.prepare(`UPDATE runtime.memory_cleanup SET next_at=?,last_at=?
          WHERE schedule=? AND next_at=? AND ` + where).run(next, due, schedule, due, owner, mode);
        if (!result.changes) return 0;
        // Reviewing one change would invalidate another preview of the same file.
        const blocked = new Set(inbox.list().map(card => scopeName(card.proposal.scope)));
        let count = 0;
        for (const item of items) {
          if (count === 20 || !inbox.hasCapacity()) break;
          const scope = scopeName(item.proposal.scope);
          if (!blocked.has(scope) && item.target && item.proposal.source.kind === 'cleanup' && inbox.propose(item)) {
            blocked.add(scope);
            count++;
          }
        }
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','memory.cleanup','processes',?)")
          .run(Date.now(), JSON.stringify([due, count]));
        return count;
      }).immediate();
    }
    return { added, beginChange, recoverChanges, inbox, cleanupDue, completeCleanup, bound, claim, preferences, settings, configure, rebuild, get, list, capture, record, used, usedEntries };
  };
}
