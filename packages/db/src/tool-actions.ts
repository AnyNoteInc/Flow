import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  digest, sourceKey, externalToolName, toolCard, toolPolicy, toolReview, toolRole, type ToolCard, type ToolCardReason, type ToolPolicy, type ToolReview, type ToolRole,
} from '@flow/shared';

const reviewRecord = toolReview.pick({ id: true, threadId: true, runId: true }).extend({ role: toolRole, digest }).strip();
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const fingerprint = (item: ToolReview) => hash(JSON.stringify(toolReview.parse(item)));

export function toolActions(db: Database.Database, mode: string) {
  function resolve(account: string, domain: string, role?: ToolRole, path?: string) {
    const owner = hash(digest.parse(account) + mode);
    const partition = path && role ? hash(owner + '/' + sourceKey.parse(path)) : owner;
    const scope = 'peer:' + partition + ':' + (role ? toolRole.parse(role) : 'domain');
    const key = role ? externalToolName.parse(domain) : hash(domain);
    return { scope, key };
  }
  function policy(user: string, target: string, role?: ToolRole, path?: string): ToolPolicy | undefined {
    const { scope, key } = resolve(user, target, role, path);
    const row = db.prepare('SELECT policy FROM permissions WHERE scope=? AND target=?').pluck().get(scope, key);
    if (row !== undefined) return toolPolicy.parse(row);
    if (path && role) {
      const previous = policy(user, target, role);
      return previous === 'allow' ? undefined : previous;
    }
  }
  /** All of them or none. */
  function setAll(user: string, epoch: number, value: ToolPolicy, targets: { target: string; role?: ToolRole; path?: string }[]) {
    db.transaction(() => {
      if (db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get() !== epoch) throw new Error('Stale access');
      const save = db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
        ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy`);
      const audit = db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','mcp.policy',?,?)");
      for (const { target, role, path } of targets) {
        const { scope, key } = resolve(user, target, role, path);
        save.run(scope, key, toolPolicy.parse(value));
        audit.run(Date.now(), key, JSON.stringify([role ?? 'domain', value]));
      }
    }).immediate();
  }
  const set = (user: string, epoch: number, target: string, value: ToolPolicy, role?: ToolRole, path?: string) => { setAll(user, epoch, value, [{ target, role, path }]); };
  /** `stored` marks a call the core makes after the approval (S8-06). In older rows an approval let a waiting call go on. */
  function create(owner: string, raw: ToolReview) {
    const review = toolReview.parse(raw);
    const token = fingerprint(review);
    db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
      VALUES(?,?,'Проверить вызов инструмента','pending',?,?)`)
      .run(review.id, mode, Date.parse(review.createdAt), JSON.stringify({ kind: 'tool', owner: digest.parse(owner), digest: token,
        threadId: review.threadId, runId: review.runId, role: review.target.role, stored: 1 }));
    return toolCard.parse({ id: review.id, status: 'pending', version: review.version, createdAt: review.createdAt, digest: token, toolRequest: review });
  }
  const audit = (actor: string, action: string, { id, threadId, runId, target }: ToolReview, token: string, outcome: (string | undefined)[] = []) =>
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'mcp.review.' + action, id, JSON.stringify([threadId, target.role, runId, token, ...outcome]));
  /** Spends the card once. False when it was already decided or is not this person's. */
  function decide(user: string, raw: ToolCard, decision: 'reject' | 'approve' | 'expire') {
    const card = toolCard.parse(raw);
    const { toolRequest: item } = card;
    if (item.id !== card.id || item.version !== card.version || card.digest !== fingerprint(item)) throw new Error('Mismatched review');
    return db.transaction(() => {
      const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'expired';
      const { changes } = db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='pending' AND version=?
        AND json_extract(content,'$.kind')='tool' AND json_extract(content,'$.owner')=? AND json_extract(content,'$.digest')=?`)
        .run(status, item.id, mode, item.version, digest.parse(user), card.digest);
      if (!changes) return false;
      if (decision !== 'expire') db.prepare(`INSERT INTO runtime.approvals(id,item_id,actor,decision,version,digest,ts)
        VALUES(?,?,'user',?,?,?,?)`).run(item.id, item.id, decision, item.version, card.digest, Date.now());
      audit(decision === 'expire' ? 'system' : 'user', status, item, card.digest);
      return true;
    }).immediate();
  }
  /** What became of an approved call. Its arguments and the answer of the server are not kept. */
  function settle(item: ToolReview, status: 'done' | 'failed' | 'unknown', reason?: ToolCardReason) {
    db.transaction(() => {
      if (!db.prepare(`UPDATE runtime.inbox_items SET content=json_set(content,'$.outcome',?) WHERE id=? AND mode=? AND status='approved'
        AND json_extract(content,'$.kind')='tool' AND json_extract(content,'$.outcome') IS NULL`)
        .run(status, item.id, mode).changes) throw new Error('No approved call');
      audit('system', status, item, fingerprint(item), [reason]);
    }).immediate();
  }
  /** Calls do not outlive the application: a waiting one is over, and nobody knows what became of one that was being made. */
  function recover() {
    return db.transaction(() => {
      const kind = "mode=? AND json_extract(content,'$.kind')='tool'";
      const lost = db.prepare(`UPDATE runtime.inbox_items SET content=json_set(content,'$.outcome','unknown') WHERE ${kind}
        AND status='approved' AND json_extract(content,'$.stored')=1 AND json_extract(content,'$.outcome') IS NULL RETURNING id,content`).all(mode) as { id: string; content: string }[];
      const rows = db.prepare(`UPDATE runtime.inbox_items SET status='expired' WHERE ${kind} AND status='pending' RETURNING id,content`).all(mode) as { id: string; content: string }[];
      return [...lost.map(row => ({ ...row, status: 'unknown' as const })), ...rows.map(row => ({ ...row, status: 'expired' as const }))].flatMap(({ id, content, status }) => {
        const result = reviewRecord.safeParse({ ...JSON.parse(content), id });
        if (!result.success) return [];
        const item = result.data;
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system',?,?,?)")
          .run(Date.now(), 'mcp.review.' + status, id, JSON.stringify([item.threadId, item.role, item.runId, item.digest]));
        return [{ ...item, status }];
      });
    }).immediate();
  }
  return { policy, set, setAll, create, decide, settle, recover };
}
