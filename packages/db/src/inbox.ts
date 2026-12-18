import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  decision, inboxItem, inboxSnapshot, runId, type ApprovalContent, type InboxDecision, type InboxFilter, type InboxItem,
} from '@flow/shared';
import type { RunStore } from './runs.js';

type Row = Omit<InboxItem, 'content' | 'createdAt' | 'digest'> & { content: string; createdAt: number };
const select = `SELECT i.id, i.run_id AS runId, i.title, i.status, i.content, i.created_at AS createdAt, i.version
  FROM runtime.inbox_items i INNER JOIN runtime.runs r ON i.run_id=r.id AND r.mode='replay'`;
function parse(row: Row) {
  const value = inboxSnapshot.parse({ ...row, content: JSON.parse(row.content), createdAt: new Date(row.createdAt).toISOString() });
  return inboxItem.parse({ ...value, digest: digest(JSON.stringify(value)) });
}
const digest = (snapshot: string) => createHash('sha256').update(snapshot).digest('hex');
const outcomes = { approve: 'approved', reject: 'rejected', return: 'returned', edit: 'pending' } as const;

export function createInboxStore(db: Database.Database, runs: RunStore) {
  function get(id: string) {
    const row = db.prepare<[string], Row>(select + ' WHERE i.id=?').get(runId.parse(id));
    if (!row) throw new Error('Unknown inbox item');
    return parse(row);
  }
  function list(filter?: InboxFilter) {
    const status = filter?.status ?? null;
    const id = filter?.runId ?? null;
    return db.prepare<[string | null, string | null, string | null, string | null], Row>(select + `
      WHERE (? IS NULL OR i.status=?) AND (? IS NULL OR i.run_id=?)
      AND (i.status!='pending' OR r.status='waiting' OR
        (r.status='running' AND json_extract(i.content,'$.kind')='computer'))
      ORDER BY (i.status='pending') DESC,i.rowid DESC LIMIT 100`).all(status, status, id, id).map(parse);
  }
  function create(id: string, content: ApprovalContent) {
    const run = runs.get(id);
    const required = content.kind === 'computer' ? 'verify' : 'approval';
    if (run.status !== 'running' || runs.activeStep(id)?.kind !== required) throw new Error('No active approval');
    const item = inboxSnapshot.parse({
      id: randomUUID(), runId: id, title: run.event.title, createdAt: new Date().toISOString(), status: 'pending', content, version: 1,
    });
    db.prepare(`INSERT INTO runtime.inbox_items (id,run_id,title,status,created_at,content)
      VALUES (?,?,?,?,?,?)`).run(item.id, id, item.title, item.status, Date.parse(item.createdAt), JSON.stringify(item.content));
    return get(item.id);
  }
  function decide(raw: InboxDecision) {
    const command = decision.parse(raw);
    return db.transaction(() => {
      const item = get(command.id);
      const run = runs.get(item.runId);
      const computer = item.content.kind === 'computer';
      const active = runs.activeStep(run.id);
      if (item.status !== 'pending' || item.version !== command.version || item.digest !== command.digest ||
          (computer ? run.status !== 'running' || active?.kind !== 'verify' :
            run.status !== 'waiting' || active?.kind !== 'approval' || active.status !== 'waiting')) {
        throw new Error('Stale approval');
      }
      if (command.decision === 'edit') {
        if (item.content.kind !== 'change') throw new Error('Cannot edit this item');
        item.content.draft = command.patch;
      }
      if (command.decision === 'return' && (item.content.kind !== 'change' || item.content.round >= 3)) {
        throw new Error('Review limit reached');
      }
      const ts = Date.now();
      const { digest: shown, ...value } = item;
      const snapshot = JSON.stringify(value);
      const hash = digest(snapshot);
      const result = db.prepare(`UPDATE runtime.inbox_items SET status=?,content=?,version=version+1
        WHERE id=? AND status='pending' AND version=?`)
        .run(outcomes[command.decision], JSON.stringify(item.content), item.id, command.version);
      if (result.changes !== 1) throw new Error('Concurrent approval');
      db.prepare(`INSERT INTO runtime.approvals (id,item_id,decision,ts,actor,snapshot,digest,comment,version)
        VALUES (?,?,?,?,'user',?,?,?,?)`).run(randomUUID(), item.id, command.decision, ts, snapshot, hash,
        command.decision === 'return' ? command.patch : null, command.version);
      db.prepare(`INSERT INTO runtime.audit_log (ts,actor,action,target,fields) VALUES (?,'user',?,?,?)`)
        .run(ts, 'inbox.' + command.decision, item.id, JSON.stringify([item.runId, String(command.version), shown, hash]));
      return get(item.id);
    }).immediate();
  }
  function decideAndResume(raw: InboxDecision) {
    return db.transaction(() => {
      const item = decide(raw);
      if (item.status === 'pending' || item.content.kind !== 'change') throw new Error('Final decision required');
      return runs.resume(item.runId);
    }).immediate();
  }
  function latest(id: string) {
    const item = list({ runId: runId.parse(id) }).find(value => value.content.kind === 'change');
    if (!item || item.status === 'pending' || item.status === 'expired') throw new Error('Decision required');
    const row = db.prepare<[string, number], { snapshot: string; digest: string; decision: 'approve' | 'reject' | 'return';
      comment: string | null }>(`SELECT decision, snapshot, digest, comment FROM runtime.approvals
        WHERE item_id=? AND version=? AND actor='user' AND decision IN ('approve','reject','return')`)
      .get(item.id, item.version - 1);
    const { digest: currentHash, ...snapshot } = item;
    if (currentHash !== digest(JSON.stringify(snapshot)) || !row || digest(row.snapshot) !== row.digest ||
      JSON.stringify({ ...snapshot, version: item.version - 1, status: 'pending' }) !== row.snapshot ||
      outcomes[row.decision] !== item.status || item.content.kind !== 'change') {
      throw new Error('Approval mismatch');
    }
    return {
      choice: row.decision === 'return' ? 'return' as const : row.decision === 'approve' ? 'approved' as const : 'rejected' as const,
      comment: row.comment ?? undefined, content: item.content, digest: row.digest, itemId: item.id,
    };
  }
  function expire(run: string) {
    const ids = db.prepare<[string], { id: string }>(`UPDATE runtime.inbox_items SET status='expired',version=version+1
      WHERE run_id=? AND status='pending' AND run_id IN (SELECT id FROM runtime.runs WHERE mode='replay') RETURNING id`)
      .all(runId.parse(run));
    return ids.map(row => get(row.id));
  }
  return { create, list, get, decide, decideAndResume, expire, latest };
}
