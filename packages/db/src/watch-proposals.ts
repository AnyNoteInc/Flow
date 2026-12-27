import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {correspondence} from './comms.js';
import { commChannel,runId, watchDecision, watchOwner, watchProposal, watchProposalCard, watchProposalSnapshot,
  type ExecutionMode, type WatchDecision, type WatchProposal } from '@flow/shared';

type Row = { id: string; status: string; created: number; version: number; content: string };
const select = `SELECT id,status,created_at AS created,version,content FROM runtime.inbox_items
  WHERE mode=? AND json_extract(content,'$.kind')='watchProposal' AND json_extract(content,'$.owner')=?`;
function parse({ id, status, version, created, content }: Row) {
  const snapshot = watchProposalSnapshot.parse({ id, version, status, createdAt: new Date(created).toISOString(),
    proposal: JSON.parse(content).proposal });
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return watchProposalCard.parse({ ...snapshot, digest });
}
export function watchProposals(db: Database.Database, mode: ExecutionMode, rights: () => string) {
  function get(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND id=?').get(mode, watchOwner.parse(owner), runId.parse(id));
    if (!row) throw new Error('Unknown proposal');
    return parse(row);
  }
  function list(owner: string) {
    return db.prepare<[string, string], Row>(select + " ORDER BY (status='pending') DESC,rowid DESC LIMIT 150")
      .all(mode, watchOwner.parse(owner)).flatMap(row => { try { return [parse(row)]; } catch { return []; } });
  }
  function grant(owner:string,{operation}:Omit<WatchProposal,'rights'>) {
    const item=operation.op==='create'?operation.input:operation.previous;
    if ('subject' in item || !commChannel.safeParse(item.source).success) return rights();
    const store=correspondence(db,mode,owner),current=store.get(item.target);
    if (current.channel!==item.source || !store.access(current.target).enabled) throw new Error('Denied');
    return createHash('sha256').update(JSON.stringify([rights(),current.digest])).digest('hex');
  }
  function request(owner: string, raw: Omit<WatchProposal, 'rights'>) {
    const proposal = watchProposal.parse({ ...raw, rights: grant(owner,raw) });
    const id = randomUUID();
    const now = Date.now();
    return db.transaction(() => {
      if (list(owner).filter(row => row.status === 'pending').length >= 100) throw new Error('Full inbox');
      db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)`)
        .run(id, mode, 'Наблюдение', now, JSON.stringify({ kind: 'watchProposal', owner, proposal }));
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, 'thread', 'watch.proposed', id, JSON.stringify([proposal.threadId, proposal.operation.op]));
      return { cardId: id };
    }).immediate();
  }
  function decide(owner: string, raw: WatchDecision, apply: (proposal: WatchProposal, id: string) => boolean) {
    const { id, digest, version, decision } = watchDecision.parse(raw);
    return db.transaction(() => {
      const { digest: existing, ...snapshot } = get(owner, id);
      if (existing !== digest || version !== snapshot.version || snapshot.status !== 'pending' ||
          (decision !== 'approve' && decision !== 'reject')) throw new Error('Stale proposal');
      const status = decision === 'reject' ? 'rejected' :
        snapshot.proposal.rights === grant(owner,snapshot.proposal) && apply(snapshot.proposal, id) ? 'approved' : 'expired';
      const now = Date.now();
      if (status !== 'expired') db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,snapshot,digest,version)
        VALUES(?,?,?,?,'user',?,?,?)`).run(randomUUID(), id, decision, now, JSON.stringify(snapshot), digest, version);
      db.prepare('UPDATE runtime.inbox_items SET status=?,version=version+1 WHERE id=? AND mode=?').run(status, id, mode);
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, 'user', 'watch.proposal.' + status, id, JSON.stringify([digest]));
      return get(owner, id);
    }).immediate();
  }
  return { request, decide, list, get };
}
