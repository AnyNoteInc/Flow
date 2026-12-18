import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  chatMessage, chatRoute, conversation, digest, historyItem, plainInstruction, runId,
  type ChatMessage, type ChatRoute, type ExecutionMode,
} from '@flow/shared';

type Thread = { id: string; route: string; updated: number; first: string };
const select = `SELECT id, route, updated_at AS updated, (SELECT content FROM runtime.messages
    WHERE thread_id=t.id ORDER BY rowid LIMIT 1) AS first
  FROM runtime.threads t WHERE owner=? AND mode=? AND source='chat'`;
function summary(row: Thread) {
  const title = chatMessage.parse(JSON.parse(row.first)).text.slice(0, 140);
  return historyItem.parse({ id: row.id, title, route: JSON.parse(row.route), updatedAt: new Date(row.updated).toISOString() });
}

export function conversationStore(db: Database.Database, mode: ExecutionMode) {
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
  function store(owner: string, id: string, route: ChatRoute, messages: ChatMessage[]) {
    const value = JSON.stringify(chatRoute.parse(route));
    const time = Date.now();
    if (!messages.length || messages.length > 100) throw new Error('Invalid chat');
    db.transaction(() => {
      const result = db.prepare(`INSERT INTO runtime.threads(id,owner,mode,source,route,created_at,updated_at)
        VALUES(?,?,?,'chat',?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at
        WHERE threads.owner=excluded.owner AND threads.mode=excluded.mode AND threads.source='chat' AND threads.route=excluded.route`)
        .run(runId.parse(id), digest.parse(owner), mode, value, time, time);
      if (!result.changes) throw new Error('Stale thread');
      db.prepare('DELETE FROM runtime.messages WHERE thread_id=?').run(id);
      const insert = db.prepare('INSERT INTO runtime.messages(id,thread_id,role,content,ts) VALUES(?,?,?,?,?)');
      for (const message of messages) insert.run(randomUUID(), id, message.role, JSON.stringify(chatMessage.parse(message)), time);
    }).immediate();
  }
  function list(owner: string) {
    return db.prepare<[string, string], Thread>(select + ' ORDER BY updated_at DESC,rowid DESC LIMIT 50')
      .all(digest.parse(owner), mode).map(summary);
  }
  function archive(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Thread>(select + ' AND id=?').get(digest.parse(owner), mode, runId.parse(id));
    if (!row) throw new Error('No such conversation');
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
  return { route, bind, store, list, archive, reserve, claimWatch, abandon, input };
}
