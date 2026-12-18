import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  digest, mailCard, mailDecision, mailSnapshot, runId, type MailDecision, type MailSnapshot,
} from '@flow/shared';
import type { RunStore } from './runs.js';

const hash = (value: MailSnapshot) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function mailReviews(db: Database.Database, runs: RunStore) {
  const mode = runs.mode;
  const base = `FROM runtime.inbox_items WHERE mode=? AND json_extract(content,'$.kind')='mail'`;
  const owned = base + " AND json_extract(content,'$.owner')=?";
  type Row = { id: string; version: number; content: string };
  function pending(owner: string, raw: ReturnType<typeof mailCard.parse>) {
    const card = mailCard.parse(raw);
    const { mail } = card;
    if (card.id !== mail.id || card.version !== mail.version || hash(mail) !== card.digest)
      throw new Error('Invalid mail decision');
    const row = db.prepare<[string, string, string], Row>('SELECT id,version,content ' + owned + " AND id=? AND status='pending'")
      .get(mode, digest.parse(owner), card.id);
    return !!row && row.version === card.version && JSON.parse(row.content).digest === card.digest &&
      runs.get(mail.runId).status === 'waiting' && runs.activeStep(mail.runId)?.id === mail.step;
  }

  function create(owner: string, raw: Omit<MailSnapshot, 'version' | 'createdAt' | 'id'>) {
    const ts = Date.now();
    const review = mailSnapshot.parse({ ...raw, id: randomUUID(), createdAt: new Date(ts).toISOString(), version: 1 });
    const step = runs.activeStep(review.runId);
    if (step?.kind !== 'approval' || step.id !== review.step || step.status !== 'running') throw new Error('Unexpected mail step');
    // The visible preview only lives in the active run. SQLite keeps no subject or note body.
    const content = JSON.stringify({ kind: 'mail', owner: digest.parse(owner), run: review.runId,
      letters: review.letters.map(letter => letter.digest), digest: hash(review) });
    db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
      VALUES(?,?,?,'pending',?,?)`).run(review.id, mode, review.action === 'remember' ? 'Сохранить сводку?' : 'Переместить в корзину?', ts, content);
    return mailCard.parse({ id: review.id, version: 1, createdAt: review.createdAt, digest: hash(review), status: 'pending', mail: review });
  }
  function edit(owner: string, card: ReturnType<typeof mailCard.parse>, raw: MailDecision) {
    const input = mailDecision.parse(raw);
    if (input.decision !== 'edit' || card.mail.action !== 'remember' || card.id !== input.id ||
        card.version !== input.version || card.digest !== input.digest || input.texts.length !== card.mail.notes.length)
      throw new Error('Invalid mail edit');
    // Scope, authorship, batch identities, file revisions and external provenance
    // never come from the editor. Only the proposed lines can change.
    const notes = card.mail.notes.map((note, i) => ({ ...note, text: input.texts[i]! }));
    if (card.mail.preserved.some(i => notes[i]!.text !== card.mail.notes[i]!.text) ||
        notes.every((note, i) => note.text === card.mail.notes[i]!.text)) throw new Error('Invalid mail edit');
    const mail = mailSnapshot.parse({ ...card.mail, notes, version: card.version + 1 });
    const next = mailCard.parse({ ...card, mail, digest: hash(mail), version: mail.version });
    return db.transaction(() => {
      if (!pending(owner, card)) throw new Error('Stale mail edit');
      const now = Date.now();
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,ts,actor,decision,digest,version)
        VALUES(?,?,?,'user','edit',?,?)`).run(randomUUID(), card.id, now, card.digest, card.version);
      db.prepare(`UPDATE runtime.inbox_items SET version=?, content=json_set(content,'$.digest',?) WHERE id=?`)
        .run(next.version, next.digest, card.id);
      db.prepare(`INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','mail.remember.edited',?,?)`)
        .run(now, card.id, JSON.stringify([mail.runId, card.digest, next.digest]));
      return next;
    }).immediate();
  }
  function decide(owner: string, card: ReturnType<typeof mailCard.parse>, raw: MailDecision) {
    const input = mailDecision.parse(raw);
    if (input.decision === 'edit') throw new Error('Mail edit cannot resume a run');
    return db.transaction(() => {
      if (card.id !== input.id || !pending(owner, card) || card.version !== input.version || card.digest !== input.digest) throw new Error('Stale mail decision');
      const status = input.decision === 'approve' ? 'approved' : 'rejected';
      const now = Date.now();
      db.prepare(`INSERT INTO runtime.approvals(id,item_id,ts,actor,decision,digest,version)
        VALUES(?,?,?,'user',?,?,?)`).run(randomUUID(), card.id, now, input.decision, card.digest, card.version);
      db.prepare('UPDATE runtime.inbox_items SET status=? WHERE id=?').run(status, card.id);
      db.prepare(`INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user',?,?,?)`)
        .run(now, 'mail.' + card.mail.action + '.' + status, card.id, JSON.stringify([card.mail.runId, card.digest]));
      return runs.resume(card.mail.runId);
    }).immediate();
  }
  function receipt(owner: string, id: string, expected: string) {
    const row = db.prepare<[string, string, string], Row & { status: string }>('SELECT id,version,status,content ' + owned + ' AND id=?')
      .get(mode, digest.parse(owner), runId.parse(id));
    if (!row || !['approved', 'rejected'].includes(row.status)) throw new Error('No review');
    const value = digest.parse(JSON.parse(row.content).digest);
    const action = row.status === 'approved' ? 'approve' : 'reject';
    const ts = db.prepare(`SELECT ts FROM runtime.approvals WHERE item_id=? AND digest=? AND version=? AND actor='user' AND decision=?`)
      .pluck().get(id, value, row.version, action);
    if (typeof ts !== 'number' || expected !== value) throw new Error('Mismatched mail decision');
    return { approved: action === 'approve', time: new Date(ts).toISOString() };
  }
  function held(owner: string) {
    const rows = db.prepare<[string, string], Row>("SELECT id,version,content " + owned + " AND status='rejected'")
      .all(mode, digest.parse(owner));
    return new Set(rows.flatMap(row => digest.array().parse(JSON.parse(row.content).letters)));
  }
  function expire(run: string) {
    db.prepare(`UPDATE runtime.inbox_items SET status='expired' WHERE mode=? AND status='pending'
      AND json_extract(content,'$.kind')='mail' AND json_extract(content,'$.run')=?`)
      .run(mode, runId.parse(run));
  }
  // Only a recorded, in-flight transfer may be rolled back after a crash.
  function transfer(intent: string | null) {
    db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','mail.transfer',?,?)")
      .run(Date.now(), mode, JSON.stringify([intent]));
  }
  function unfinished(): string | null {
    const row = db.prepare("SELECT fields FROM runtime.audit_log WHERE action='mail.transfer' AND target=? ORDER BY rowid DESC LIMIT 1")
      .pluck().get(mode);
    return row ? JSON.parse(String(row))[0] : null;
  }
  return { create, pending, edit, decide, receipt, held, expire, transfer, unfinished };
}
