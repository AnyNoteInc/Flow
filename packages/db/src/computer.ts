import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  computerAppId, computerCard, computerPolicy, computerReview, computerRule, digest, maxComputerRules,
  type ComputerCard, type ComputerPolicy, type ComputerReview, type ComputerRule,
} from '@flow/shared';

const fingerprint = (item: ComputerReview) => createHash('sha256').update(JSON.stringify(computerReview.parse(item))).digest('hex');

/** S8-08: what the person decided about programs of this Mac, and the cards of the agent that wait for them. */
export function computerStore(db: Database.Database, mode: string) {
  const audit = (actor: 'user' | 'agent' | 'system', action: string, target: string, fields: unknown[]) =>
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)').run(Date.now(), actor, action, target, JSON.stringify(fields));

  function rules(): ComputerRule[] {
    return db.prepare('SELECT app,name,policy FROM computer_apps ORDER BY name COLLATE NOCASE,app LIMIT ?').all(maxComputerRules)
      .flatMap(row => { const rule = computerRule.safeParse(row); return rule.success ? [rule.data] : []; });
  }
  function policy(app: string): ComputerPolicy {
    const row = computerPolicy.safeParse(db.prepare('SELECT policy FROM computer_apps WHERE app=?').pluck().get(computerAppId.parse(app)));
    return row.success ? row.data : 'ask';
  }
  /** The program joins the list once the person has answered a card about it. The oldest without a decision gives way. */
  function met(app: string, name: string) {
    const rule = computerRule.parse({ app, name, policy: 'ask' });
    db.transaction(() => {
      db.prepare(`INSERT INTO computer_apps(app,name,policy,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(app) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at`).run(rule.app, rule.name, rule.policy, Date.now());
      db.prepare(`DELETE FROM computer_apps WHERE policy='ask' AND app IN (SELECT app FROM computer_apps
        ORDER BY policy='ask',updated_at DESC LIMIT -1 OFFSET ?)`).run(maxComputerRules);
    }).immediate();
  }
  function setPolicy(app: string, value: ComputerPolicy) {
    db.transaction(() => {
      if (!db.prepare('UPDATE computer_apps SET policy=?,updated_at=? WHERE app=?').run(computerPolicy.parse(value), Date.now(), computerAppId.parse(app)).changes)
        throw new Error('Unknown program');
      audit('user', 'computer.app', app, [value]);
    }).immediate();
  }

  // What the card says stays out of the audit: the agent's words may repeat a letter.
  const facts = ({ request, conversation }: ComputerReview) => [conversation, request.kind, request.app ?? null, ...(request.kind === 'app' ? [request.wants] : [request.items.length])];
  function create(owner: string, raw: ComputerReview): ComputerCard {
    const review = computerReview.parse(raw);
    const token = fingerprint(review);
    db.transaction(() => {
      db.prepare("INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)")
        .run(review.id, mode, review.request.kind === 'app' ? 'Доступ к программе' : 'Подтвердить действие', Date.parse(review.createdAt),
          JSON.stringify({ kind: 'computerAsk', owner: digest.parse(owner), digest: token, conversation: review.conversation, request: review.request.kind }));
      audit('agent', 'computer.review.created', review.id, facts(review));
    }).immediate();
    return computerCard.parse({ id: review.id, version: 1, digest: token, createdAt: review.createdAt, status: 'pending', computerRequest: review });
  }
  /** Spends the card once. False when it was already decided or is not this person's. */
  function decide(owner: string, raw: ComputerCard, decision: 'approve' | 'look' | 'reject' | 'expire') {
    const card = computerCard.parse(raw);
    const item = card.computerRequest;
    if (item.id !== card.id || card.digest !== fingerprint(item) || (decision === 'look' && item.request.kind !== 'app')) throw new Error('Mismatched review');
    const status = decision === 'reject' ? 'rejected' : decision === 'expire' ? 'expired' : 'approved';
    return db.transaction(() => {
      const { changes } = db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='pending' AND version=?
        AND json_extract(content,'$.kind')='computerAsk' AND json_extract(content,'$.owner')=? AND json_extract(content,'$.digest')=?`)
        .run(status, item.id, mode, item.version, digest.parse(owner), card.digest);
      if (!changes) return false;
      if (decision !== 'expire') db.prepare(`INSERT INTO runtime.approvals(id,item_id,actor,decision,version,digest,ts) VALUES(?,?,'user',?,?,?,?)`)
        .run(item.id, item.id, decision === 'reject' ? 'reject' : 'approve', item.version, card.digest, Date.now());
      audit(decision === 'expire' ? 'system' : 'user', 'computer.review.' + (decision === 'look' ? 'look' : status), item.id, facts(item));
      return true;
    }).immediate();
  }
  /** Cards do not outlive the application: the answer that waited for them is gone. */
  function recover() {
    return db.transaction(() => {
      const rows = db.prepare(`UPDATE runtime.inbox_items SET status='expired' WHERE mode=? AND status='pending'
        AND json_extract(content,'$.kind')='computerAsk' RETURNING id`).pluck().all(mode) as string[];
      for (const id of rows) audit('system', 'computer.review.expired', id, []);
      return rows.length;
    }).immediate();
  }
  return { rules, policy, met, setPolicy, create, decide, recover };
}
