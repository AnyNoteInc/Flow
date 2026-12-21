import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { digest as ownerDigest, commentBody, commentFailure, issueComment, jiraIssueKey, runId,
  type CommentFailure, type IssueComment } from '@flow/shared';

type Row = Omit<IssueComment, 'digest' | 'createdAt' | 'reason'> & { createdAt: number; reason: string | null };
type Revision = Pick<IssueComment, 'id' | 'version' | 'digest'>;
const select = `SELECT c.id,c.run_id AS runId,c.origin,c.issue,c.body AS comment,c.status,c.reason,c.version,c.created_at AS createdAt
  FROM runtime.issue_comments c JOIN runtime.runs r ON r.id=c.run_id AND r.mode=c.mode AND r.history_pruned_at IS NULL WHERE c.mode=? AND c.owner=?`;
/** The issue and the exact text, as the Jira client checks them before it posts. */
export const issueCommentDigest = (issue: string, body: string) => createHash('sha256').update(issue + '\n' + body).digest('hex');
const parse = ({ createdAt, reason, ...row }: Row) => issueComment.parse({ ...row, ...(reason && { reason }),
  createdAt: new Date(createdAt).toISOString(), digest: issueCommentDigest(row.issue, row.comment) });

/** S6-17.4b: proposed Jira comments of one person. A card is sent only from the state its approval left it in. */
export function issueCommentStore(db: Database.Database, mode: string) {
  const audit = (actor: 'user' | 'system', action: string, card: IssueComment) =>
    db.prepare('INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,?,?,?,?)')
      .run(Date.now(), actor, 'jira.comment.' + action, card.id, JSON.stringify([card.runId, card.issue, card.version, card.digest]));
  function get(owner: string, id: string) {
    const row = db.prepare<[string, string, string], Row>(select + ' AND c.id=?').get(mode, ownerDigest.parse(owner), runId.parse(id));
    if (!row) throw new Error('Unknown comment');
    return parse(row);
  }
  function list(owner: string) {
    return db.prepare<[string, string], Row>(select + " ORDER BY (c.status IN ('pending','failed','applying')) DESC,c.rowid DESC LIMIT 100")
      .all(mode, ownerDigest.parse(owner)).map(parse);
  }
  function propose(owner: string, run: string, origin: IssueComment['origin'], issue: string, body: string) {
    return db.transaction(() => {
      const target = jiraIssueKey.parse(issue), text = commentBody.parse(body);
      const prior = db.prepare<unknown[], { id: string }>(`SELECT id FROM runtime.issue_comments WHERE run_id=? AND mode=? AND owner=? AND
        (origin='process' AND ?='process' OR issue=? AND status IN ('pending','applying','failed'))`).get(run, mode, ownerDigest.parse(owner), origin, target);
      if (prior) return get(owner, prior.id);
      const id = randomUUID();
      db.prepare(`INSERT INTO runtime.issue_comments(id,run_id,mode,owner,origin,issue,body,status,created_at) VALUES(?,?,?,?,?,?,?,'pending',?)`)
        .run(id, runId.parse(run), mode, owner, origin, target, text, Date.now());
      const card = get(owner, id);
      audit(origin === 'user' ? 'user' : 'system', 'proposed', card);
      return card;
    }).immediate();
  }
  function move(owner: string, at: Revision, from: IssueComment['status'][], action: string, patch: { status: IssueComment['status']; issue?: string; comment?: string }) {
    return db.transaction(() => {
      const card = get(owner, at.id);
      if (!from.includes(card.status) || card.version !== at.version || card.digest !== at.digest) throw new Error('Stale comment');
      db.prepare('UPDATE runtime.issue_comments SET status=?,issue=?,body=?,reason=NULL,version=version+1 WHERE id=?')
        .run(patch.status, jiraIssueKey.parse(patch.issue ?? card.issue), commentBody.parse(patch.comment ?? card.comment), card.id);
      const next = get(owner, card.id);
      audit('user', action, next);
      return next;
    }).immediate();
  }
  /** What Jira answered to a comment that is being sent. */
  function finish(owner: string, id: string, result: { comment: string } | { reason: CommentFailure }) {
    return db.transaction(() => {
      const card = get(owner, id);
      if (card.status !== 'applying') throw new Error('Not being sent');
      if ('comment' in result) db.prepare("UPDATE runtime.issue_comments SET status='approved',comment_id=?,version=version+1 WHERE id=?").run(result.comment, id);
      else db.prepare("UPDATE runtime.issue_comments SET status='failed',reason=?,version=version+1 WHERE id=?").run(commentFailure.parse(result.reason), id);
      const next = get(owner, id);
      audit('system', 'comment' in result ? 'sent' : 'failed', next);
      return next;
    }).immediate();
  }
  /** After a crash nobody knows whether Jira took the comment; the person repeats it, and Jira keeps the first one. */
  function recover() {
    db.prepare("UPDATE runtime.issue_comments SET status='failed',reason='interrupted',version=version+1 WHERE mode=? AND status='applying'").run(mode);
  }
  return {
    get, list, propose, finish, recover,
    approve: (owner: string, at: Revision) => move(owner, at, ['pending', 'failed'], 'approved', { status: 'applying' }),
    reject: (owner: string, at: Revision) => move(owner, at, ['pending', 'failed'], 'rejected', { status: 'rejected' }),
    edit: (owner: string, at: Revision, issue: string, comment: string) => move(owner, at, ['pending', 'failed'], 'edited', { status: 'pending', issue, comment }),
  };
}
export type IssueCommentStore = ReturnType<typeof issueCommentStore>;
