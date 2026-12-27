import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  digest, sourceKey, externalToolName, toolCard, toolPolicy, toolReview, toolRole, type ToolCard, type ToolCardReason, type ToolPolicy, type ToolReview, type ToolRole,
} from '@flow/shared';

const reviewRecord = toolReview.pick({ id: true, threadId: true, runId: true }).extend({ role: toolRole, digest }).strip();
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const fingerprint = (item: ToolReview) => hash(JSON.stringify(toolReview.parse(item)));

/** A tool of a server for one caller. `wire` is the server's own name of it, `name` the one the model sees: rights follow the first. */
export interface ToolRight { role: ToolRole; name: string; path?: string; wire?: string }
const ownerOf = (account: string, mode: string) => hash(digest.parse(account) + mode);
const scopeOf = (owner: string, role: ToolRole, path?: string) => 'peer:' + (path ? hash(owner + '/' + sourceKey.parse(path)) : owner) + ':' + toolRole.parse(role);
/** «Разрешить» was given to a server that is no longer there or has changed. What limits it stays (S8-06). */
export function withdrawAllowed(db: Database.Database, account: string, mode: string, path: string) {
  const remove = db.prepare("DELETE FROM permissions WHERE scope=? AND policy='allow'");
  for (const role of toolRole.options) remove.run(scopeOf(ownerOf(account, mode), role, path));
}

export function toolActions(db: Database.Database, mode: string) {
  /** `target`: a whole address or program, or one tool. */
  function resolve(account: string, target: string | ToolRight) {
    const owner = ownerOf(account, mode);
    if (typeof target === 'string') return { scope: 'peer:' + owner + ':domain', key: hash(target) };
    const { role, name, path, wire } = target;
    return { scope: scopeOf(owner, role, path), key: wire === undefined ? externalToolName.parse(name) : 'wire/' + hash(wire) };
  }
  function policy(user: string, target: string | ToolRight): ToolPolicy | undefined {
    const { scope, key } = resolve(user, target);
    const row = db.prepare('SELECT policy FROM permissions WHERE scope=? AND target=?').pluck().get(scope, key);
    if (row !== undefined) return toolPolicy.parse(row);
    if (typeof target === 'string' || !target.path) return;
    // Earlier versions kept a right by the visible name, with the file or without it. Only a limit still counts.
    const { role, name, path } = target;
    const previous = target.wire === undefined ? policy(user, { role, name }) : policy(user, { role, name, path });
    return previous === 'allow' ? undefined : previous;
  }
  /** All of them or none. */
  function setAll(user: string, epoch: number, value: ToolPolicy, targets: (string | ToolRight)[]) {
    db.transaction(() => {
      if (db.prepare('SELECT epoch FROM access_revision WHERE id=1').pluck().get() !== epoch) throw new Error('Stale access');
      const save = db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
        ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy`);
      const audit = db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','mcp.policy',?,?)");
      for (const target of targets) {
        const { scope, key } = resolve(user, target);
        save.run(scope, key, toolPolicy.parse(value));
        audit.run(Date.now(), key, JSON.stringify([typeof target === 'string' ? 'domain' : target.role, value]));
      }
    }).immediate();
  }
  const set = (user: string, epoch: number, target: string | ToolRight, value: ToolPolicy) => { setAll(user, epoch, value, [target]); };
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
