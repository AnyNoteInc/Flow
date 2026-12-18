import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { commandCard, commandContent, commandDecision, commandSnapshot, runId,
  type CommandContent, type CommandDecision, type ExecutionMode } from '@flow/shared';

type Row = { id: string; created: number; content: string; status: string; version: number };
const select = `SELECT id,created_at AS created,content,status,version FROM runtime.inbox_items
  WHERE mode=? AND workflow_id IS NULL AND run_id IS NULL AND json_extract(content,'$.kind')='command'`;
function parse(row: Row) {
  const snapshot = commandSnapshot.parse({ id: row.id, createdAt: new Date(row.created).toISOString(),
    command: JSON.parse(row.content).command, status: row.status, version: row.version });
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return commandCard.parse({ ...snapshot, digest });
}

export function commandStore(db: Database.Database, mode: ExecutionMode, rights: (workflow: string) => string) {
  function get(id: string) {
    const row = db.prepare<[string, string], Row>(select + ' AND id=?').get(mode, runId.parse(id));
    if (!row) throw new Error('Unknown request');
    return parse(row);
  }
  function find(id: string) {
    const row = db.prepare<[string, string], Row>(select + ' AND id=?').get(mode, runId.parse(id));
    return row && parse(row);
  }
  function list() {
    return db.prepare<[string], Row>(select + " ORDER BY (status IN ('pending','applying')) DESC,rowid DESC LIMIT 100").all(mode).map(parse);
  }
  const capacity = () => db.prepare<[string], number>(`SELECT count(*) FROM runtime.inbox_items
    WHERE mode=? AND workflow_id IS NULL AND run_id IS NULL AND status IN ('pending','applying')
    AND json_extract(content,'$.kind')='command'`).pluck();
  function create(content: CommandContent, fixed?: string) {
    const command = commandContent.parse(content);
    return db.transaction(() => {
      if (fixed && db.prepare(select + ' AND id=?').get(mode, runId.parse(fixed))) {
        const existing = get(fixed);
        if (JSON.stringify(existing.command) !== JSON.stringify(command)) throw new Error('Request identity conflict');
        return existing;
      }
      if (command.rights !== rights(command.workflowId) || (capacity().get(mode) ?? 0) >= 100)
        throw new Error('Unavailable');
      const id = fixed ?? randomUUID();
      const now = Date.now();
      db.prepare("INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)")
        .run(id, mode, command.tool, now, JSON.stringify({ kind: 'command', command }));
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, command.role === 'rule' ? 'system' : 'thread', 'command.request', id, JSON.stringify([command.tool, command.requester]));
      return get(id);
    }).immediate();
  }
  function decide(value: CommandDecision, current: boolean) {
    const message = commandDecision.parse(value);
    return db.transaction(() => {
      const { digest, ...snapshot } = get(message.id);
      const { command } = snapshot;
      if (snapshot.version !== message.version || snapshot.status !== 'pending' || message.digest !== digest)
        throw new Error('Inactive command');
      const valid = current && command.rights === rights(command.workflowId);
      const now = Date.now();
      const state = valid ? (message.decision === 'approve' ? 'applying' : 'rejected') : 'expired';
      const result = db.prepare(`UPDATE runtime.inbox_items SET status=?, version=version+1
        WHERE id=? AND version=? AND mode=? AND status='pending'`).run(state, message.id, message.version, mode);
      if (result.changes !== 1) throw new Error('Stale request');
      if (valid) db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
        VALUES(?,?,?,?,'user',?,?,?)`).run(randomUUID(), message.id, message.decision, now, JSON.stringify(snapshot), digest, message.version);
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, valid ? 'user' : 'system', 'command.' + state, message.id, JSON.stringify([command.tool, digest]));
      return get(message.id);
    }).immediate();
  }
  function confirmed(id: string) {
    const item = get(id);
    const receipt = db.prepare<[string, number], { snapshot: string; digest: string }>(
      "SELECT snapshot,digest FROM runtime.approvals WHERE item_id=? AND version=? AND decision='approve' AND actor='user'")
      .get(item.id, item.version - 1);
    const original = commandSnapshot.parse({ id: item.id, createdAt: item.createdAt,
      status: 'pending', version: item.version - 1, command: item.command });
    if (item.status !== 'applying' || !receipt || JSON.stringify(original) !== receipt.snapshot ||
        createHash('sha256').update(receipt.snapshot).digest('hex') !== receipt.digest) throw new Error('No decision');
    return item;
  }
  function finish(id: string, state: 'approved' | 'expired') {
    return db.transaction(() => {
      const item = confirmed(id);
      db.prepare("UPDATE runtime.inbox_items SET status=?,version=version+1 WHERE id=? AND version=? AND mode=?")
        .run(state, item.id, item.version, mode);
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), 'system', 'command.' + state, item.id, JSON.stringify([item.command.tool, item.digest]));
      return get(id);
    }).immediate();
  }
  function recovering() {
    return db.prepare<[string], Row>(select + " AND status='applying' ORDER BY rowid").all(mode).map(parse);
  }
  return { create, get, find, list, decide, confirmed, finish, recovering };
}
