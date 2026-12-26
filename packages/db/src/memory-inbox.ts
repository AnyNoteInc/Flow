import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  localFactEligible, type MemoryPreferences, memoryBatch, memoryBatchCard, type MemoryBatch, type MemoryBatchCard, memoryCandidate, memoryCard, memoryDecision, memoryProposal, runId, scopeName, type ExecutionMode,
  type MemoryCandidate, type MemoryCard, type MemoryBatchDecision, type MemoryDecision, type MemoryEntry, type MemoryProposal,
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
function sealed(input: Omit<MemoryBatch, 'digest'>) {
  const batch = memoryBatch.parse({ ...input, digest: '0'.repeat(64) });
  return { ...batch, digest: hash(batch) };
}
function parseBatch(row: Row): MemoryBatchCard {
  const batch = memoryBatch.parse(JSON.parse(row.card));
  if (batch.id !== row.id || sealed(batch).digest !== batch.digest) throw new Error('Invalid memory receipt');
  return memoryBatchCard.parse({ ...batch, kind: 'memoryBatch', status: row.status });
}
function parse(row: Row) {
  const card = memoryCandidate.parse(JSON.parse(row.card));
  if (card.id !== row.id || signed(card).digest !== card.digest) throw new Error('Invalid memory receipt');
  return memoryCard.parse({ ...card, kind: 'memory', status: row.status });
}

export function memoryInbox(db: Database.Database, owner: string, mode: ExecutionMode, preferences: () => MemoryPreferences) {
  const base = 'owner=? AND mode=?';
  const select = 'SELECT id,status,card FROM runtime.memory_candidates WHERE ' + base;
  const key = base + ' AND id=?';
  function audit(action: string, id: string, version: number, digest: string, actor = 'user') {
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'memory.' + action, id, JSON.stringify([version, digest]));
  }
  function list() {
    return waiting('IS NULL').map(parse);
  }
  // A card holds one proposed note or, with `items`, all notes of one save from a chat (S8-09).
  function waiting(items: 'IS NULL' | 'IS NOT NULL') {
    return db.prepare<[string, string], Row>(select + ` AND status IN ('pending','applying') AND json_extract(card,'$.items') ${items}
      ORDER BY ts DESC LIMIT 150`).all(owner, mode);
  }
  function approval(id: string, version: number, digest: string) {
    const row = db.prepare<[string, string, string, number, string], { ts: number; actor: 'user' | 'rule' }>(
      `SELECT a.ts, a.actor FROM runtime.approvals a JOIN runtime.memory_candidates c ON c.id=a.item_id
      WHERE c.owner=? AND c.mode=? AND a.item_id=? AND a.version=? AND a.digest=?
      AND a.decision='approve' AND a.actor IN ('user','rule')`).get(owner, mode, runId.parse(id), version, digest);
    if (!row) throw new Error('No memory approval');
    return { confirmedAt: new Date(row.ts).toISOString(), confirmedBy: row.actor };
  }
  function approvedAt(id: string, version: number, digest: string, actor: 'user' | 'rule' = 'user') {
    const receipt = approval(id, version, digest);
    if (receipt.confirmedBy !== actor) throw new Error('Different actor');
    return receipt.confirmedAt;
  }
  function verifiesRule(entry: MemoryEntry) {
    const { id, confirmedAt, scope, text, source, category, by } = entry;
    const receipt = db.prepare(`SELECT a.snapshot FROM runtime.approvals a JOIN runtime.memory_candidates c ON c.id=a.item_id
      WHERE c.owner=? AND c.mode=? AND a.item_id=? AND a.ts=? AND a.actor='rule' AND a.decision='approve'
      AND c.status IN ('applying','accepted')`).pluck().get(owner, mode, id.slice(2), Date.parse(confirmedAt));
    return receipt === JSON.stringify(hash(memoryProposal.parse({ scope, text, source, category, by })));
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
  const sourceKey = ({ scope, by }: Pick<MemoryProposal, 'scope' | 'by'>, identity: string) => hash(['source', scopeName(scope), by, identity]);
  // Whether a suggestion from this source was ever made, whatever the owner decided about it.
  function known(proposal: Pick<MemoryProposal, 'scope' | 'by'>, sourceIdentity: string) {
    return !!db.prepare('SELECT 1 FROM runtime.memory_candidates WHERE ' + base + ' AND fingerprint=?')
      .get(owner, mode, sourceKey(proposal, sourceIdentity));
  }
  function propose(raw: Suggestion, sourceIdentity?: string) {
    const proposal = memoryProposal.parse(raw.proposal);
    const fingerprintKey = signature(proposal, raw.target);
    // A summary may change between runs. Keep a second, content-free receipt for the
    // source, independent of edits to the proposed text and of the eventual decision.
    const source = sourceIdentity && sourceKey(proposal, sourceIdentity);
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM runtime.memory_candidates WHERE ' + base + ' AND fingerprint IN (?,?)')
        .get(owner, mode, fingerprintKey, source ?? fingerprintKey)) return;
      if (!hasCapacity()) throw new Error('Слишком много предложений памяти.');
      const id = randomUUID();
      const ts = Date.now();
      const value = signed({ ...raw, proposal, id, version: 1, createdAt: new Date(ts).toISOString() });
      db.prepare("INSERT INTO runtime.memory_candidates VALUES(?,?,?,?,'pending',?,?)")
        .run(owner, mode, id, fingerprintKey, JSON.stringify(value), ts);
      if (source) db.prepare("INSERT INTO runtime.memory_candidates VALUES(?,?,?,?,'superseded',NULL,?)")
        .run(owner, mode, randomUUID(), source, ts);
      db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
        VALUES(?,?,'Запомнить?','pending',?,?)`).run(id, mode, ts, JSON.stringify({ kind: 'memory', owner }));
      audit('proposed', id, 1, value.digest, proposal.by === 'user' ? 'user' : 'thread');
      return get(id);
    }).immediate();
  }
  function proposeBatch(raw: Omit<MemoryBatch, 'id' | 'version' | 'digest' | 'createdAt' | 'items'> & { texts: string[] }) {
    return db.transaction(() => {
      if (!hasCapacity()) return;
      const id = randomUUID(), ts = Date.now(), { texts, ...batch } = raw;
      const card = sealed({ ...batch, id, version: 1, createdAt: new Date(ts).toISOString(),
        items: texts.map((text, i) => ({ id: 'm-' + id + '-' + (i + 1), text })) });
      // The person asked for this save, so the same text may be offered again after it was forgotten or rejected.
      db.prepare("INSERT INTO runtime.memory_candidates VALUES(?,?,?,?,'pending',?,?)")
        .run(owner, mode, id, hash(['batch', id]), JSON.stringify(card), ts);
      db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
        VALUES(?,?,'Запомнить?','pending',?,?)`).run(id, mode, ts, JSON.stringify({ kind: 'memory', owner }));
      audit('proposed', id, 1, card.digest, 'thread');
      return id;
    }).immediate();
  }
  function batches() { return waiting('IS NOT NULL').map(parseBatch); }
  function batch(id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND id=?').get(owner, mode, runId.parse(id));
    if (!row?.card) throw new Error('Нет активного предложения.');
    return parseBatch(row);
  }
  /** One decision for the whole card. `items` is what the person left on it; the receipt is about exactly that. */
  function decideBatch({ id, version, digest, decision, items }: MemoryBatchDecision) {
    db.transaction(() => {
      const { status, ...rest } = batch(id), shown = memoryBatch.parse(Object.fromEntries(Object.entries(rest).filter(([name]) => name !== 'kind')));
      // An approved card whose write never happened can still be refused.
      if ((status !== 'pending' && decision !== 'reject') || version !== shown.version || digest !== shown.digest) throw new Error('Stale decision');
      const changed = items && JSON.stringify(items) !== JSON.stringify(shown.items);
      if (changed && items.some(item => !shown.items.some(({ id }) => id === item.id))) throw new Error('Unknown note');
      const card = changed ? sealed({ ...shown, version: version + 1, items }) : shown;
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,digest,version,snapshot) VALUES(?,?,?,?,'user',?,?,NULL)`)
        .run(randomUUID(), id, decision, Date.now(), card.digest, card.version);
      const next = decision === 'approve' ? 'applying' : 'rejected';
      db.prepare('UPDATE runtime.memory_candidates SET status=?,card=? WHERE ' + key)
        .run(next, decision === 'approve' ? JSON.stringify(card) : null, owner, mode, id);
      db.prepare('UPDATE runtime.inbox_items SET status=?,version=? WHERE id=?').run(next, card.version, id);
      audit(decision, id, card.version, card.digest);
    }).immediate();
  }
  function finishBatch(id: string) {
    db.transaction(() => {
      const { status, version, digest } = batch(id);
      if (status !== 'applying') throw new Error('Unexpected memory state');
      db.prepare("UPDATE runtime.memory_candidates SET status='accepted',card=NULL WHERE " + key).run(owner, mode, id);
      db.prepare("UPDATE runtime.inbox_items SET status='approved' WHERE id=?").run(id);
      audit('accepted', id, version, digest, 'system');
    }).immediate();
  }
  // A rule can only ever approve a newly created local fact. No existing
  // candidate can acquire a rule receipt, even if a caller replays its input.
  function diagnostic(raw: Suggestion, expected: number) {
    return db.transaction(() => {
      if (raw.target || !localFactEligible(raw.proposal)) throw new Error('Not a diagnostic');
      const card = propose(raw);
      if (!card) return;
      const { value, revision } = preferences();
      if (revision !== expected || !value.automatic.some(kind => kind === card.proposal.scope.kind)) return card;
      const { id, version, digest } = card;
      recordDecision({ id, version, digest, decision: 'approve' }, raw.fileRevision, 'rule');
      return get(id);
    }).immediate();
  }
  function decide(raw: MemoryDecision, revision: string | null) { return recordDecision(raw, revision, 'user'); }
  function updatePreview(next: MemoryCandidate) {
    db.prepare('UPDATE runtime.memory_candidates SET card=? WHERE ' + key).run(JSON.stringify(next), owner, mode, next.id);
    db.prepare('UPDATE runtime.inbox_items SET version=version+1 WHERE id=?').run(next.id);
  }
  function recordDecision(raw: MemoryDecision, revision: string | null, actor: 'user' | 'rule') {
    const decision = memoryDecision.parse(raw);
    return db.transaction(() => {
      const { id, version, digest } = decision;
      const card = get(id);
      if (version !== card.version || digest !== card.digest || card.status !== 'pending') throw new Error('Stale decision');
      const conflict = revision !== card.fileRevision && decision.decision !== 'reject';
      const action = conflict ? 'conflict' : decision.decision;
      const now = Date.now();
      if (action === 'edit') {
        if (card.target && (decision.text === card.target.before || decision.text === card.target.keep?.text))
          throw new Error('No change');
        const previous = signature(card.proposal, card.target);
        const next = signature({ ...card.proposal, text: decision.text! },
          card.target ? { ...card.target, operation: 'replace' } : undefined);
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
        const evidence = actor === 'rule' ? JSON.stringify(hash(card.proposal)) : null;
        db.prepare(`INSERT INTO runtime.approvals(id,item_id,decision,ts,actor,digest,version,snapshot)
          VALUES(?,?,?,?,?,?,?,?)`).run(randomUUID(), id, action, now, actor, digest, version, evidence);
      }
      if (action === 'edit' || action === 'conflict') {
        const next = signed({ id, version: version + 1, createdAt: card.createdAt,
          proposal: { ...card.proposal, text: action === 'edit' ? decision.text! : card.proposal.text },
          reason: card.reason, fileRevision: revision, target: card.target && action === 'edit' ?
            { ...card.target, operation: 'replace' } : card.target });
        updatePreview(next);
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
  function expire(decision: Pick<MemoryDecision, 'id' | 'version' | 'digest'>,source=false) {
    return db.transaction(() => {
      const { id, version, digest, target, status,proposal } = get(decision.id);
      const allowed=source ? !target && ['message','step','log'].includes(proposal.source.kind):!!target;
      if (status !== 'pending' || !allowed || digest !== decision.digest || version !== decision.version)
        throw new Error('Changed suggestion');
      db.prepare("UPDATE runtime.memory_candidates SET status='superseded', card=NULL, fingerprint=? WHERE " + key)
        .run(hash([id, 'expired']), owner, mode, id);
      db.prepare("UPDATE runtime.inbox_items SET status='expired' WHERE id=?").run(id);
      audit('expired', id, version, digest, 'system');
      return 'conflict' as const;
    }).immediate();
  }
  function finish(id: string, applied: boolean, appendedRevision?: string) {
    db.transaction(() => {
      const card = get(id);
      if (card.status !== 'applying') throw new Error('Unexpected memory state');
      const draft = applied && card.proposal.scope.kind === 'team';
      db.prepare('UPDATE runtime.memory_candidates SET status=?,card=NULL WHERE ' + key)
        .run(applied ? 'accepted' : 'superseded', owner, mode, id);
      const content = draft ? { kind: 'memoryDraft', owner, proposal: card.proposal } : { kind: 'memory', owner };
      db.prepare('UPDATE runtime.inbox_items SET status=?,content=? WHERE id=?')
        .run(applied ? 'approved' : 'expired', JSON.stringify(content), id);
      // Only a known append by the core can advance sibling previews. An old UI
      // receipt cannot authorize the new version, and unrelated changes still conflict.
      if (applied && appendedRevision && !card.target && card.proposal.by === 'mail-reviewer' &&
          card.proposal.scope.kind === 'workflow' && card.proposal.source.kind === 'run') {
        for (const other of list()) {
          if (other.status !== 'pending' || other.target || other.fileRevision !== card.fileRevision ||
              other.proposal.by !== card.proposal.by || scopeName(other.proposal.scope) !== scopeName(card.proposal.scope)) continue;
          const next = signed({ id: other.id, version: other.version + 1, createdAt: other.createdAt,
            proposal: other.proposal, reason: other.reason, fileRevision: appendedRevision });
          updatePreview(next);
          audit('refreshed', other.id, next.version, next.digest, 'system');
        }
      }
      audit(draft ? 'draft' : applied ? 'accepted' : 'expired', id, card.version, card.digest, 'system');
    }).immediate();
  }
  function drafts() {
    return db.prepare(`SELECT content FROM runtime.inbox_items WHERE mode=? AND json_extract(content,'$.kind')='memoryDraft'
      AND json_extract(content,'$.owner')=? ORDER BY created_at DESC LIMIT 100`).pluck().all(mode, owner)
      .map(value => memoryProposal.parse(JSON.parse(String(value)).proposal));
  }
  return { batches, batch, proposeBatch, decideBatch, finishBatch, list, get, hasCapacity, known, propose, diagnostic, decide,
    invalidateTarget:(card:Pick<MemoryDecision,'id'|'version'|'digest'>)=>expire(card),
    invalidateSource:(card:MemoryCard)=>expire(card,true),finish, drafts, approvedAt, approval, verifiesRule };
}
