import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  chatMessage, chatRoute, contextUsage, conversation, digest, historyItem, plainInstruction, runId, sessionModel,
  type ChatMessage, type ChatRoute, type ContextUsage, type ExecutionMode, type HistoryFilter, type SessionChange, type SessionModel,
} from '@flow/shared';

type Thread = { id: string; route: string; updated: number; first: string; title: string | null; pinned: number | null; archived: number | null };
const select = `SELECT id, route, updated_at AS updated, title, pinned_at AS pinned, archived_at AS archived,
    (SELECT content FROM runtime.messages WHERE thread_id=t.id ORDER BY rowid LIMIT 1) AS first
  FROM runtime.threads t WHERE owner=? AND mode=? AND source='chat' AND removed_at IS NULL`;
/** What a session keeps besides its text: the memory switch, whether it holds outside data, the model and how full its context is. */
export interface SessionSettings { memory: boolean; external?: boolean; model?: SessionModel; context?: ContextUsage }
const values = ({ memory, external, model, context }: SessionSettings) => {
  const choice = model && sessionModel.parse(model), usage = context && contextUsage.parse(context);
  return [Number(memory), choice?.model ?? null, choice?.effort ?? null, usage?.tokens ?? null, usage?.window ?? null, Number(!!external)];
};
/** S8-07: one chat took the place of these kinds; their sessions go on in it. */
const former = "json_extract(threads.route,'$.kind') IN ('design','watch','mcp') AND json_extract(excluded.route,'$.kind')='personal'";
const firstLine = (text: string) => text.slice(0, 140);
function summary(row: Thread) {
  const title = row.title ?? firstLine(chatMessage.parse(JSON.parse(row.first)).text);
  return historyItem.parse({ id: row.id, title, route: JSON.parse(row.route), updatedAt: new Date(row.updated).toISOString(),
    pinned: row.pinned !== null, archived: row.archived !== null });
}

export function conversationStore(db: Database.Database, mode: ExecutionMode) {
  // Deleted text is overwritten in the database file; purge() also empties its write-ahead log.
  db.pragma('secure_delete = ON');
  function route(owner: string): ChatRoute {
    const row = db.prepare('SELECT route FROM chat_routes WHERE owner=? AND mode=?').pluck().get(digest.parse(owner), mode);
    return row ? chatRoute.parse(JSON.parse(String(row))) : { kind: 'personal' };
  }
  function bind(owner: string, input: ChatRoute) {
    const next = chatRoute.parse(input);
    db.prepare(`INSERT INTO chat_routes(owner,mode,route) VALUES(?,?,?)
      ON CONFLICT(owner,mode) DO UPDATE SET route=excluded.route`)
      .run(digest.parse(owner), mode, JSON.stringify(next));
    return next;
  }
  function store(owner: string, id: string, route: ChatRoute, messages: ChatMessage[], settings: SessionSettings = { memory: false }) {
    const value = JSON.stringify(chatRoute.parse(route));
    const time = Date.now();
    if (!messages.length || messages.length > 100) throw new Error('Invalid chat');
    return db.transaction(() => {
      // The title is the first message of the session and stays when older messages leave the window.
      const result = db.prepare(`INSERT INTO runtime.threads(id,owner,mode,source,route,created_at,updated_at,title,memory,model,effort,context_tokens,context_window,external)
        VALUES(?,?,?,'chat',?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,archived_at=NULL,memory=excluded.memory,
          model=excluded.model,effort=excluded.effort,context_tokens=excluded.context_tokens,context_window=excluded.context_window,
          external=max(threads.external,excluded.external),route=excluded.route
        WHERE threads.owner=excluded.owner AND threads.mode=excluded.mode AND threads.source='chat' AND threads.removed_at IS NULL
          AND (threads.route=excluded.route OR ${former})`)
        .run(runId.parse(id), digest.parse(owner), mode, value, time, time, firstLine(messages[0]!.text), ...values(settings));
      if (!result.changes) throw new Error('Stale thread');
      db.prepare('DELETE FROM runtime.messages WHERE thread_id=?').run(id);
      const insert = db.prepare('INSERT INTO runtime.messages(id,thread_id,role,content,ts) VALUES(?,?,?,?,?)');
      for (const message of messages) insert.run(randomUUID(), id, message.role, JSON.stringify(chatMessage.parse(message)), time);
      return summary(find(owner, id));
    }).immediate();
  }
  function list(owner: string, filter: HistoryFilter = {}) {
    const rows = db.prepare<[string, string], Thread>(select + ` AND archived_at IS ${filter.archived ? 'NOT NULL' : 'NULL'}
      ORDER BY pinned_at IS NULL,updated_at DESC,rowid DESC LIMIT ${filter.query ? 1000 : 200}`).all(digest.parse(owner), mode);
    if (!filter.query) return rows.map(summary);
    // SQLite compares only Latin letters without case, so the search runs here.
    const query = filter.query.toLocaleLowerCase('ru');
    const texts = db.prepare<[string], string>("SELECT json_extract(content,'$.text') FROM runtime.messages WHERE thread_id=?").pluck();
    const found = [];
    for (const row of rows) {
      const item = summary(row);
      const has = (text: string) => text.toLocaleLowerCase('ru').includes(query);
      if (has(item.title) || texts.all(row.id).some(has)) found.push(item);
      if (found.length === 200) break;
    }
    return found;
  }
  function find(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Thread>(select + ' AND id=?').get(digest.parse(owner), mode, runId.parse(id));
    if (!row) throw new Error('No such conversation');
    return row;
  }
  function update(owner: string, id: string, change: SessionChange) {
    return db.transaction(() => {
      find(owner, id);
      const now = Date.now();
      const set = (column: 'title' | 'pinned_at' | 'archived_at', value: string | number | null) =>
        db.prepare(`UPDATE runtime.threads SET ${column}=? WHERE id=?`).run(value, id);
      if (change.title !== undefined) set('title', change.title);
      if (change.pinned !== undefined) set('pinned_at', change.pinned ? now : null);
      if (change.archived !== undefined) set('archived_at', change.archived ? now : null);
      return summary(find(owner, id));
    }).immediate();
  }
  /** Hides a session at once. purge() deletes it when the time to undo is over. */
  function remove(owner: string, id: string) {
    return db.transaction(() => {
      find(owner, id);
      const now = Date.now();
      db.prepare('UPDATE runtime.threads SET removed_at=? WHERE id=?').run(now, id);
      return now;
    }).immediate();
  }
  function restore(owner: string, id: string) {
    return db.transaction(() => {
      const result = db.prepare(`UPDATE runtime.threads SET removed_at=NULL WHERE id=? AND owner=? AND mode=? AND source='chat' AND removed_at IS NOT NULL`)
        .run(runId.parse(id), digest.parse(owner), mode);
      if (!result.changes) throw new Error('Already deleted');
      return summary(find(owner, id));
    }).immediate();
  }
  /**
   * Deletes the text of sessions removed at or before the given time and returns how many still wait.
   * A session keeps its request while a run started from it is not finished: that run reads the message.
   */
  function purge(before: number) {
    const { deleted, waiting } = db.transaction(() => {
      const ids = db.prepare<[string, number], string>(`SELECT id FROM runtime.threads t WHERE mode=? AND source='chat' AND removed_at<=?
        AND NOT EXISTS (SELECT 1 FROM runtime.chat_requests c JOIN runtime.runs r ON r.id=c.id AND r.mode=c.mode
          WHERE c.thread_id=t.id AND r.finished_at IS NULL)`).pluck().all(mode, before);
      for (const id of ids) {
        db.prepare('UPDATE runtime.codex_threads SET forget_at=? WHERE thread_id=? AND mode=?').run(Date.now(), id, mode);
        db.prepare('DELETE FROM runtime.messages WHERE thread_id=?').run(id);
        db.prepare('DELETE FROM runtime.chat_requests WHERE thread_id=? AND mode=?').run(id, mode);
        db.prepare('DELETE FROM runtime.threads WHERE id=?').run(id);
      }
      const waiting = Number(db.prepare("SELECT count(*) FROM runtime.threads WHERE mode=? AND source='chat' AND removed_at IS NOT NULL").pluck().get(mode));
      return { deleted: ids.length, waiting };
    }).immediate();
    // Every saved answer rewrites the messages, so the log holds many copies of a deleted text.
    if (deleted) db.pragma('runtime.wal_checkpoint(TRUNCATE)');
    return waiting;
  }
  /** Remembers a Codex thread of a session: the last one continues it, all of them go with it. */
  function attach(id: string, thread: string) {
    db.prepare('INSERT INTO runtime.codex_threads(id,mode,thread_id,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(thread, mode, runId.parse(id), Date.now());
  }
  /** The thread may still be answering: the session goes on in a new one, the old one is only deleted with it. */
  function detach(thread: string) {
    db.prepare('UPDATE runtime.codex_threads SET detached_at=? WHERE id=? AND mode=?').run(Date.now(), thread, mode);
  }
  /** The settings of a saved session. A chat without messages has no row yet. */
  function remember(owner: string, id: string, settings: SessionSettings) {
    db.prepare(`UPDATE runtime.threads SET memory=?,model=?,effort=?,context_tokens=?,context_window=?,external=max(external,?)
      WHERE id=? AND owner=? AND mode=? AND source='chat'`).run(...values(settings), runId.parse(id), digest.parse(owner), mode);
  }
  /** Codex threads whose session is gone. A row leaves only after Codex has deleted the thread. */
  function forgotten() {
    return db.prepare<[string], string>('SELECT id FROM runtime.codex_threads WHERE mode=? AND forget_at IS NOT NULL ORDER BY forget_at').pluck().all(mode);
  }
  function forgot(thread: string) {
    db.prepare('DELETE FROM runtime.codex_threads WHERE id=? AND mode=? AND forget_at IS NOT NULL').run(thread, mode);
  }
  /** What a reopened session needs besides its messages. */
  function continuation(owner: string, id: string): SessionSettings & { thread?: string } {
    find(owner, id);
    const row = db.prepare<[string], { memory: number | null; external: number; model: string | null; effort: string | null; tokens: number | null; size: number | null }>(
      'SELECT memory,external,model,effort,context_tokens AS tokens,context_window AS size FROM runtime.threads WHERE id=?').get(id)!;
    const last = db.prepare<[string, string], { id: string; detached: number | null }>(`SELECT id,detached_at AS detached FROM runtime.codex_threads
      WHERE thread_id=? AND mode=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(id, mode);
    return { memory: row.memory === 1 && !row.external, ...(row.external && { external: true }), thread: last?.detached === null ? last.id : undefined,
      ...(row.model && { model: sessionModel.parse({ model: row.model, ...(row.effort && { effort: row.effort }) }) }),
      ...(row.tokens !== null && { context: contextUsage.parse({ tokens: row.tokens, ...(row.size && { window: row.size }) }) }) };
  }
  function archive(owner: string, id: string) {
    const row = find(owner, id);
    const messages = db.prepare('SELECT content FROM runtime.messages WHERE thread_id=? ORDER BY rowid LIMIT 100')
      .pluck().all(id).map(raw => JSON.parse(String(raw)));
    return conversation.parse({ ...summary(row), messages });
  }
  // Reserve a private request before dispatch. Retransmission cannot attach
  // a changed body to the same run or silently target a different workflow.
  function reserve(owner: string, thread: string, requestId: string, target: ChatRoute, text: string) {
    const route = chatRoute.options[3].parse(target);
    const value = JSON.stringify({ route, text: plainInstruction.max(320).parse(text) });
    const args = [digest.parse(owner), mode, runId.parse(requestId)];
    return db.transaction(() => {
      const old = db.prepare('SELECT id,payload,thread_id AS thread FROM runtime.chat_requests WHERE owner=? AND mode=? AND request_id=?')
        .get(...args) as { id: string; payload: string; thread: string } | undefined;
      if (old) {
        if (old.payload !== value || old.thread !== thread) throw new Error('Message mismatch');
        if (!db.prepare('SELECT 1 FROM runtime.runs WHERE id=? AND mode=?').get(old.id, mode))
          throw new Error('Dispatch interrupted');
        return { id: old.id, fresh: false };
      }
      const id = randomUUID();
      db.prepare('INSERT INTO runtime.chat_requests(id,owner,mode,request_id,thread_id,payload) VALUES(?,?,?,?,?,?)')
        .run(id, ...args, runId.parse(thread), value);
      return { id, fresh: true };
    }).immediate();
  }
  function input(id: string, owner: string) {
    const row = db.prepare(`SELECT c.payload FROM runtime.chat_requests c JOIN runtime.runs r ON c.id=r.id AND r.mode=c.mode
      WHERE c.mode=? AND c.id=? AND c.owner=? AND r.workflow_id=json_extract(c.payload,'$.route.id')
        AND r.graph_digest=json_extract(c.payload,'$.route.version.digest') AND r.graph_revision=json_extract(c.payload,'$.route.version.revision')`)
      .pluck().get(mode, runId.parse(id), digest.parse(owner));
    if (!row) throw new Error('Missing message');
    return plainInstruction.max(320).parse(JSON.parse(String(row)).text);
  }
  function claimWatch(owner: string, thread: string, requestId: string, text: string) {
    const payload = JSON.stringify({ route: { kind: 'watch' }, text: plainInstruction.max(320).parse(text) });
    const args = [digest.parse(owner), mode, runId.parse(requestId)];
    const result = db.prepare('INSERT OR IGNORE INTO runtime.chat_requests(id,owner,mode,request_id,thread_id,payload) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(), ...args, runId.parse(thread), payload);
    if (result.changes) return true;
    if (!db.prepare('SELECT 1 FROM runtime.chat_requests WHERE owner=? AND mode=? AND request_id=? AND thread_id=? AND payload=?')
      .get(...args, thread, payload)) throw new Error('Request mismatch');
    return false;
  }
  function abandon(id: string) {
    db.prepare('DELETE FROM runtime.chat_requests WHERE id=? AND mode=? AND NOT EXISTS (SELECT 1 FROM runtime.runs WHERE id=?)')
      .run(id, mode, id);
  }
  return { route, bind, store, list, archive, update, remove, restore, purge, attach, detach, remember, forgotten, forgot, continuation, reserve, claimWatch, abandon, input };
}
