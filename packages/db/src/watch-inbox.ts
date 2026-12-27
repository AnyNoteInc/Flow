import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  commChannel,runId, watchCard, watchDecision, watchOwner, watchSnapshot, type ExecutionMode,
  type ObservationHit, type WatchCard,type WatchDecision, type WatchHit,
} from '@flow/shared';

type Row = { id: string; version: number; created: number; status: string; content: string; receipt: string };
const select = `SELECT i.id,i.version,i.status,i.created_at AS created,i.content,h.receipt
  FROM runtime.inbox_items i JOIN runtime.watch_hits h ON i.id=h.id JOIN watches w ON w.id=h.watch_id
  WHERE i.mode=? AND w.mode=i.mode AND w.owner=? AND json_extract(i.content,'$.kind')='watch'`;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function parse(row: Row) {
  const { hit, launch } = JSON.parse(row.content);
  const snapshot = watchSnapshot.parse({ id: row.id, version: row.version, status: row.status,
    createdAt: new Date(row.created).toISOString(), hit, launch });
  if (JSON.stringify(snapshot.hit) !== row.receipt) throw new Error('Missing observation receipt');
  return watchCard.parse({ ...snapshot, digest: hash(JSON.stringify(snapshot)) });
}

export function watchInbox(db: Database.Database, mode: ExecutionMode, rights: (workflow: string, revision?: number) => string) {
  function insert(hit: WatchHit | ObservationHit) {
    if ('version' in hit) return add(hit, hit.title);
    // A process consumes its own receipt. If n8n was lost, make the same
    // response visible to the owner, without giving it another execution.
    if (hit.creator==='process' && hit.runId && commChannel.safeParse(hit.source).success &&
        !db.prepare("SELECT 1 FROM runtime.runs WHERE id=? AND mode=? AND status IN ('failed','interrupted')")
          .get(hit.runId,mode)) return;
    if (commChannel.safeParse(hit.source).success && hit.eventId &&
        db.prepare(`SELECT 1 FROM runtime.inbox_items i JOIN runtime.watch_hits h ON h.id=i.id
          WHERE i.mode=? AND h.event_id=? AND json_extract(h.receipt,'$.target')=?
          AND ((?='run' AND json_extract(h.receipt,'$.action')=json(?)) OR
               (?<>'run' AND json_extract(h.receipt,'$.action.kind')<>'run'))`)
          .get(mode,hit.eventId,hit.target,hit.action.kind,JSON.stringify(hit.action),hit.action.kind)) return;
    add(hit, hit.target);
  }
  function add(hit: WatchHit | ObservationHit, title: string) {
    const launch = hit.action.kind === 'run' ? { runId: randomUUID(), rights: rights(hit.action.id, hit.action.version.revision) } : undefined;
    db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)`)
      .run(hit.id, mode, title, Date.parse(hit.at), JSON.stringify({ kind: 'watch', hit, launch }));
  }
  function get(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND i.id=?').get(mode, watchOwner.parse(owner), runId.parse(id));
    if (!row) throw new Error('Unknown notice');
    return parse(row);
  }
  function list(owner: string) {
    watchOwner.parse(owner);
    // Include hits recorded before the Inbox projection was installed.
    const missing = db.prepare(`SELECT h.receipt FROM runtime.watch_hits h JOIN watches w ON w.id=h.watch_id
      WHERE w.owner=? AND w.mode=? AND h.receipt IS NOT NULL
        AND (json_extract(h.receipt,'$.creator')<>'process' OR w.source NOT IN ('${commChannel.options.join("','")}')
          OR EXISTS (SELECT 1 FROM runtime.runs r WHERE r.id=json_extract(h.receipt,'$.runId') AND r.mode=w.mode
            AND r.status IN ('failed','interrupted')))
        AND NOT EXISTS
        (SELECT 1 FROM runtime.inbox_items i WHERE i.id=h.id) ORDER BY h.rowid DESC LIMIT 100`).pluck().all(owner, mode);
    for (const value of missing) {
      const hit = watchSnapshot.shape.hit.safeParse(JSON.parse(String(value))).data;
      if (hit) insert(hit);
    }
    return db.prepare<[string, string], Row>(select + ` ORDER BY (i.status IN ('pending','applying')) DESC,i.rowid DESC LIMIT 150`)
      .all(mode, owner).flatMap(row => { try { return [parse(row)]; } catch { return []; } });
  }
  function update(id: string, version: number, status: string, actor: 'user' | 'system') {
    const row = db.prepare('UPDATE runtime.inbox_items SET status=?,version=version+1 WHERE id=? AND mode=? AND version=?')
      .run(status, id, mode, version);
    if (!row.changes) throw new Error('Stale notice');
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'watch.' + status, id, JSON.stringify([version]));
  }
  function decide(owner: string, raw: WatchDecision, valid: boolean) {
    const { id, decision, version, digest } = watchDecision.parse(raw);
    return db.transaction(() => {
      const { digest: expected, ...snapshot } = get(owner, id);
      if (digest !== expected || version !== snapshot.version) throw new Error('Notice changed');
      if (decision === 'retry') return confirmed(owner, id);
      if (snapshot.status !== 'pending' || !!snapshot.launch === (decision === 'read')) throw new Error('Invalid decision');
      if (decision === 'read') update(id, version, 'read', 'user');
      else if (decision === 'approve' && !valid) update(id, version, 'expired', 'system');
      else {
        db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
          VALUES(?,?,?,?,'user',?,?,?)`).run(randomUUID(), id, decision, Date.now(), JSON.stringify(snapshot), digest, version);
        update(id, version, decision === 'approve' ? 'applying' : 'rejected', 'user');
      }
      return get(owner, id);
    }).immediate();
  }
  function confirmed(owner: string, id: string) {
    const item = get(owner, id);
    const original = watchSnapshot.parse({ id, version: item.version - 1, createdAt: item.createdAt,
      status: 'pending', hit: item.hit, launch: item.launch });
    const text = JSON.stringify(original);
    if (!item.launch || item.status !== 'applying' || !db.prepare(`SELECT 1 FROM runtime.approvals
      WHERE item_id=? AND version=? AND decision='approve' AND actor='user' AND snapshot=? AND digest=?`)
      .get(id, original.version, text, hash(text))) throw new Error('Missing watch approval');
    return item;
  }
  function finish(owner: string, id: string, accepted: boolean) {
    return db.transaction(() => {
      const item = confirmed(owner, id);
      update(id, item.version, accepted ? 'approved' : 'expired', 'system');
      return get(owner, id);
    }).immediate();
  }
  function consume(owner:string,ref:Pick<WatchCard,'id'|'version'|'digest'>,action:()=>string) {
    return db.transaction(()=>{
      decide(owner,{...ref,decision:'read'},true);
      return runId.parse(action());
    }).immediate();
  }
  return { insert, get, list, decide, confirmed, finish,consume };
}
