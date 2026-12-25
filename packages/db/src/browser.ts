import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  browserAccount, browserCard, browserReview, browserSiteKey, browserSitePolicy, digest,
  type BrowserAccount, type BrowserCard, type BrowserReview, type BrowserSiteRule,
} from '@flow/shared';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const fingerprint = (item: BrowserReview) => hash(JSON.stringify(browserReview.parse(item)));
const scope = 'browser-site';

/** S7-08: what the person allowed the agent in the built-in browser, and the cards that wait for them. */
export function browserStore(db: Database.Database, mode: string) {
  function sites(): BrowserSiteRule[] {
    return (db.prepare('SELECT target AS site, policy FROM permissions WHERE scope=? ORDER BY target').all(scope) as BrowserSiteRule[])
      .flatMap(row => browserSiteKey.safeParse(row.site).success && browserSitePolicy.safeParse(row.policy).success ? [row] : []);
  }
  function site(key: string) {
    const row = db.prepare('SELECT policy FROM permissions WHERE scope=? AND target=?').pluck().get(scope, browserSiteKey.parse(key));
    const policy = browserSitePolicy.safeParse(row);
    return policy.success ? policy.data : undefined;
  }
  function setSite(key: string, policy: 'allow' | 'deny' | null, actor: 'user' | 'system' = 'user') {
    const target = browserSiteKey.parse(key);
    db.transaction(() => {
      if (policy === null) db.prepare('DELETE FROM permissions WHERE scope=? AND target=?').run(scope, target);
      else db.prepare(`INSERT INTO permissions(scope,target,policy) VALUES(?,?,?)
        ON CONFLICT(scope,target) DO UPDATE SET policy=excluded.policy`).run(scope, target, browserSitePolicy.parse(policy));
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(Date.now(), actor, 'browser.site', target, JSON.stringify([policy]));
    }).immediate();
  }
  function accounts(): BrowserAccount[] {
    return (db.prepare('SELECT site, username, secret FROM browser_accounts ORDER BY site').all() as BrowserAccount[])
      .flatMap(row => browserAccount.safeParse(row).success ? [row] : []);
  }
  function account(key: string) {
    const row = db.prepare('SELECT site, username, secret FROM browser_accounts WHERE site=?').get(browserSiteKey.parse(key));
    const parsed = browserAccount.safeParse(row);
    return parsed.success ? parsed.data : undefined;
  }
  function setAccount(key: string, value: Omit<BrowserAccount, 'site'> | null) {
    const site = browserSiteKey.parse(key);
    db.transaction(() => {
      if (value === null) db.prepare('DELETE FROM browser_accounts WHERE site=?').run(site);
      else {
        const row = browserAccount.parse({ site, ...value });
        db.prepare(`INSERT INTO browser_accounts(site,username,secret,updated_at) VALUES(?,?,?,?)
          ON CONFLICT(site) DO UPDATE SET username=excluded.username, secret=excluded.secret, updated_at=excluded.updated_at`)
          .run(row.site, row.username, row.secret, Date.now());
      }
      db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'user','browser.account',?,?)")
        .run(Date.now(), site, JSON.stringify([value ? 'set' : 'removed']));
    }).immediate();
  }

  function create(owner: string, raw: BrowserReview): BrowserCard {
    const review = browserReview.parse(raw);
    const token = fingerprint(review);
    db.prepare(`INSERT INTO runtime.inbox_items(id,mode,title,status,created_at,content) VALUES(?,?,?,'pending',?,?)`)
      .run(review.id, mode, review.request.kind === 'site' ? 'Разрешить сайт' : 'Отправить форму', Date.parse(review.createdAt),
        JSON.stringify({ kind: 'browser', owner: digest.parse(owner), digest: token, threadId: review.threadId, request: review.request.kind }));
    db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'agent','browser.review.created',?,?)")
      .run(Date.now(), review.id, JSON.stringify([review.threadId, review.request.kind, review.site, token]));
    return browserCard.parse({ id: review.id, version: 1, digest: token, createdAt: review.createdAt, status: 'pending', browserRequest: review });
  }
  /** Spends the card once. False when it was already decided or is not this person's. */
  function decide(owner: string, raw: BrowserCard, decision: 'approve' | 'reject' | 'expire') {
    const card = browserCard.parse(raw);
    const item = card.browserRequest;
    if (item.id !== card.id || card.digest !== fingerprint(item)) throw new Error('Mismatched review');
    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'expired';
    return db.transaction(() => {
      const now = Date.now();
      const { changes } = db.prepare(`UPDATE runtime.inbox_items SET status=? WHERE id=? AND mode=? AND status='pending' AND version=?
        AND json_extract(content,'$.kind')='browser' AND json_extract(content,'$.owner')=? AND json_extract(content,'$.digest')=?`)
        .run(status, item.id, mode, item.version, digest.parse(owner), card.digest);
      if (!changes) return false;
      if (decision !== 'expire') db.prepare(`INSERT INTO runtime.approvals(id,item_id,actor,decision,version,digest,ts)
        VALUES(?,?,'user',?,?,?,?)`).run(item.id, item.id, decision, item.version, card.digest, now);
      db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
        .run(now, decision === 'expire' ? 'system' : 'user', 'browser.review.' + status, item.id,
          JSON.stringify([item.threadId, item.request.kind, item.site, card.digest]));
      return true;
    }).immediate();
  }
  /** Cards do not outlive the application: the page they showed is gone. */
  function recover() {
    return db.transaction(() => {
      const rows = db.prepare(`UPDATE runtime.inbox_items SET status='expired' WHERE mode=? AND status='pending'
        AND json_extract(content,'$.kind')='browser' RETURNING id`).pluck().all(mode) as string[];
      for (const id of rows) db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system','browser.review.expired',?,'[]')")
        .run(Date.now(), id);
      return rows.length;
    }).immediate();
  }
  return { sites, site, setSite, accounts, account, setAccount, create, decide, recover };
}
