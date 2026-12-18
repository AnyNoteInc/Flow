import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  digest, sourceKey, externalToolName, toolCard, toolPolicy, toolReview, toolRole, type ToolCard, type ToolPolicy, type ToolReview, type ToolRole,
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
  function set(user: string, epoch: number, target: string, value: ToolPolicy, role?: ToolRole, path?: string) {
    const { scope, key } = resolve(user, target, role, path);
    db.transaction(() => {
      if (db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get() !== epoch) throw new Error('Stale access');
      db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
        ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy`).run(scope, key, toolPolicy.parse(value));
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','mcp.policy',?,?)")
        .run(Date.now(), key, JSON.stringify([role ?? 'domain', value]));
    }).immediate();
  }
  function create(owner: string, raw: ToolReview) {
    const review = toolReview.parse(raw);
    const token = fingerprint(review);
    db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content)
      VALUES(?,?,'Проверить вызов инструмента','pending',?,?)`)
      .run(review.id, mode, Date.parse(review.createdAt), JSON.stringify({ kind: 'tool', owner: digest.parse(owner), digest: token,
        threadId: review.threadId, runId: review.runId, role: review.target.role }));
    return toolCard.parse({ id: review.id, status: 'pending', version: review.version, createdAt: review.createdAt, digest: token, toolRequest: review });
  }
  function decide(user: string, raw: ToolCard, decision: 'reject' | 'approve' | 'expire') {
    const card = toolCard.parse(raw);
    const { toolRequest: item } = card;
    if (item.id !== card.id || item.version !== card.version || card.digest !== fingerprint(item)) throw new Error('Mismatched review');
    db.transaction(() => {
      const now = Date.now();
      const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'expired';
      const { changes } = db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='pending' AND version=?
        AND json_extract(content,'$.kind')='tool' AND json_extract(content,'$.owner')=? AND json_extract(content,'$.digest')=?`)
        .run(status, item.id, mode, item.version, digest.parse(user), card.digest);
      if (!changes) throw new Error('Decision already spent');
      if (decision !== 'expire') db.prepare(`INSERT INTO runtime.approvals(id,item_id,actor,decision,version,digest,ts)
        VALUES(?,?,'user',?,?,?,?)`).run(item.id, item.id, decision, item.version, card.digest, now);
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, decision === 'expire' ? 'system' : 'user', 'mcp.review.' + status, item.id,
          JSON.stringify([item.threadId, item.target.role, item.runId, card.digest]));
    }).immediate();
  }
  function recover() {
    return db.transaction(() => {
      const rows = db.prepare(`UPDATE runtime.inbox_items SET status='expired' WHERE mode=? AND status='pending'
        AND json_extract(content,'$.kind')='tool' RETURNING id,content`).all(mode) as { id: string; content: string }[];
      return rows.flatMap(({ id, content }) => {
        const result = reviewRecord.safeParse({ ...JSON.parse(content), id });
        if (!result.success) return [];
        const item = result.data;
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','mcp.review.expired',?,?)")
          .run(Date.now(), id, JSON.stringify([item.threadId, item.role, item.runId, item.digest]));
        return [item];
      });
    }).immediate();
  }
  return { policy, set, create, decide, recover };
}
