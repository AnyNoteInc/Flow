import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  memoryCandidate, memoryCard, memoryDecision, memoryProposal, runId, scopeName, type ExecutionMode,
  type MemoryCandidate, type MemoryDecision, type MemoryProposal,
} from '@flow/shared';

type Suggestion = Pick<MemoryCandidate, 'proposal' | 'fileRevision' | 'reason' | 'target'>;
type Row = { status: string; card: string; id: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function signed(input: Omit<MemoryCandidate, 'digest'>) {
  const card = memoryCandidate.parse({ ...input, digest: '0'.repeat(64) });
  return { ...card, digest: hash(card) };
}
function fingerprint(proposal: MemoryProposal) {
  return hash([scopeName(proposal.scope), proposal.category, proposal.text.toLowerCase().replace(/\s+/g, ' '),
    proposal.source.repo, proposal.source.internal]);
}
function signature(proposal: MemoryProposal, target?: MemoryCandidate['target']) {
  return target ? hash([fingerprint(proposal), target]) : fingerprint(proposal);
}
function parse(row: Row) {
  const card = memoryCandidate.parse(JSON.parse(row.card));
  if (card.id !== row.id || signed(card).digest !== card.digest) throw new Error('Invalid memory receipt');
  return memoryCard.parse({ ...card, kind: 'memory', status: row.status });
}

export function memoryInbox(db: Database.Database, owner: string, mode: ExecutionMode) {
  const base = 'owner=? AND mode=?';
  const select = 'SELECT id,status,card FROM runtime.memory_candidates WHERE ' + base;
  const key = base + ' AND id=?';
  function audit(action: string, id: string, version: number, digest: string, actor = 'user') {
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'memory.' + action, id, JSON.stringify([version, digest]));
  }
  function list() {
    return db.prepare<[string, string], Row>(select + " AND status IN ('pending','applying') ORDER BY ts DESC LIMIT 150")
      .all(owner, mode).map(parse);
  }
  function approvedAt(id: string, version: number, digest: string, actor: 'user' | 'rule' = 'user') {
    const ts = db.prepare(`SELECT a.ts FROM runtime.approvals a JOIN runtime.memory_candidates c ON c.id=a.item_id
      WHERE c.owner=? AND c.mode=? AND a.item_id=? AND a.version=? AND a.digest=?
      AND a.decision='approve' AND a.actor=?`).pluck().get(owner, mode, runId.parse(id), version, digest, actor);
    if (typeof ts !== 'number') throw new Error('No memory approval');
    return new Date(ts).toISOString();
  }
  function get(id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND id=?').get(owner, mode, runId.parse(id));
    if (!row?.card) throw new Error('Нет активного предложения.');
    const card = parse(row);
    if (card.status === 'applying') {
      const receipt = db.prepare(`SELECT ts,actor FROM runtime.approvals WHERE item_id=? AND version=? AND digest=?
        AND decision='approve'`).get(id, card.version, card.digest);
      if (!receipt) throw new Error('No memory approval');
    }
    return card;
  }
  function hasCapacity(thread?: string) {
    const full = db.prepare('SELECT 1 FROM runtime.memory_candidates WHERE ' + base +
      " AND status IN ('pending','applying') LIMIT 1 OFFSET 149").get(owner, mode);
    if (full && thread) db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','memory.capacity',?,'[]')")
      .run(Date.now(), runId.parse(thread));
    return !full;
  }
  function propose(raw: Suggestion) {
    const proposal = memoryProposal.parse(raw.proposal);
    const fingerprintKey = signature(proposal, raw.target);
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM runtime.memory_candidates WHERE ' + base + ' AND fingerprint=?')
        .get(owner, mode, fingerprintKey)) return;
      if (!hasCapacity()) throw new Error('Слишком много предложений памяти.');
      const id = randomUUID();
      const ts = Date.now();
      const value = signed({ ...raw, proposal, id, version: 1, createdAt: new Date(ts).toISOString() });
      db.prepare("INSERT INTO runtime.memory_candidates VALUES(?,?,?,?,'pending',?,?)")
        .run(owner, mode, id, fingerprintKey, JSON.stringify(value), ts);
      db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
        VALUES(?,?,'Запомнить?','pending',?,?)`).run(id, mode, ts, JSON.stringify({ kind: 'memory', owner }));
      audit('proposed', id, 1, value.digest, proposal.by === 'user' ? 'user' : 'thread');
      return get(id);
    }).immediate();
  }
  function decide(raw: MemoryDecision, revision: string | null, actor: 'user' | 'rule' = 'user') {
    const decision = memoryDecision.parse(raw);
    return db.transaction(() => {
      const { id, version, digest } = decision;
      const card = get(id);
      if (version !== card.version || digest !== card.digest || card.status !== 'pending') throw new Error('Stale decision');
      const conflict = revision !== card.fileRevision && decision.decision !== 'reject';
      const action = conflict ? 'conflict' : decision.decision;
      const now = Date.now();
      if (action === 'edit') {
        const previous = signature(card.proposal, card.target);
        const next = signature({ ...card.proposal, text: decision.text! }, card.target);
        if (previous !== next) {
          if (db.prepare('SELECT 1 FROM runtime.memory_candidates WHERE ' + base + ' AND fingerprint=?')
            .get(owner, mode, next)) return 'duplicate' as const;
          db.prepare('UPDATE runtime.memory_candidates SET fingerprint=? WHERE ' + key).run(next, owner, mode, id);
          db.prepare("INSERT INTO runtime.memory_candidates VALUES(?,?,?,?,'superseded',NULL,?)")
            .run(owner, mode, randomUUID(), previous, now);
        }
      }
      if (action !== 'conflict') {
        // The immutable receipt records the hash of the reviewed data, never
        // private notes which the owner may later choose to forget.
        db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,digest,version)
          VALUES(?,?,?,?,?,?,?)`).run(randomUUID(), id, action, now, actor, digest, version);
      }
      if (action === 'edit' || action === 'conflict') {
        const next = signed({ id, version: version + 1, createdAt: card.createdAt,
          proposal: { ...card.proposal, text: action === 'edit' ? decision.text! : card.proposal.text },
          reason: card.reason, fileRevision: revision, target: card.target });
        db.prepare('UPDATE runtime.memory_candidates SET card=? WHERE ' + key).run(JSON.stringify(next), owner, mode, id);
        db.prepare('UPDATE runtime.inbox_items SET version=version+1 WHERE id=?').run(id);
      } else {
        const status = action === 'approve' ? 'applying' : 'rejected';
        db.prepare(`UPDATE runtime.memory_candidates SET status=?,card=CASE WHEN ?='rejected' THEN NULL ELSE card END
          WHERE ${key}`).run(status, status, owner, mode, id);
        db.prepare('UPDATE runtime.inbox_items SET status=? WHERE id=?').run(status, id);
      }
      audit(action, id, version, digest, actor);
      return action;
    }).immediate();
  }
  function finish(id: string, applied: boolean) {
    db.transaction(() => {
      const card = get(id);
      if (card.status !== 'applying') throw new Error('Unexpected memory state');
      const draft = applied && card.proposal.scope.kind === 'team';
      db.prepare('UPDATE runtime.memory_candidates SET status=?,card=NULL WHERE ' + key)
        .run(applied ? 'accepted' : 'superseded', owner, mode, id);
      const content = draft ? { kind: 'memoryDraft', owner, proposal: card.proposal } : { kind: 'memory', owner };
      db.prepare('UPDATE runtime.inbox_items SET status=?,content=? WHERE id=?')
        .run(applied ? 'approved' : 'expired', JSON.stringify(content), id);
      audit(draft ? 'draft' : applied ? 'accepted' : 'expired', id, card.version, card.digest, 'system');
    }).immediate();
  }
  function drafts() {
    return db.prepare(`SELECT content FROM runtime.inbox_items WHERE mode=? AND json_extract(content,'$.kind')='memoryDraft'
      AND json_extract(content,'$.owner')=? ORDER BY created_at DESC LIMIT 100`).pluck().all(mode, owner)
      .map(value => memoryProposal.parse(JSON.parse(String(value)).proposal));
  }
  return { list, get, hasCapacity, propose, decide, finish, drafts, approvedAt };
}
