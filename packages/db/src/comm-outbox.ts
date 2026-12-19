import { communicationLimits } from './comm-limits.js';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { commPause, type CommLimits, commDetail, commDispatch, commReceipt, runId, type CommAccess, type CommDetail,
  type CommDispatch, type CommOutcome, type CommPost, type CommTarget, type ExecutionMode } from '@flow/shared';

type Row = { operation: string; thread: string; state: 'pending' | 'sending' | 'unknown'; snapshot: string;
  digest: string; version: number };
type Authority = {
  access(target: CommTarget): CommAccess;
  get(id: string): CommDetail;
  update(id: string, state: Pick<CommDetail, 'status' | 'previous' | 'operation' | 'analysis' | 'draft' | 'runId' | 'approvedDigest' | 'receipt'>, now: number): void;
  echo(post: CommPost, at: number): void;
};
export function communicationOutbox(db: Database.Database, owner: string, mode: ExecutionMode, auth: Authority) {
  const limits = communicationLimits(db,owner,mode);
  const select = `SELECT o.operation,o.thread_id AS thread,o.state,a.snapshot,a.digest,a.version
    FROM runtime.comm_outbox o JOIN runtime.threads t ON o.thread_id=t.id
    JOIN runtime.approvals a ON o.approval_id=a.id AND a.item_id=t.id
    WHERE t.owner=? AND t.mode=? AND a.actor='user' AND a.decision='approve' `;
  function pending() {
    return db.prepare<[string,string],string>(select +
      "AND o.state IN ('pending','sending') ORDER BY o.created_at,o.rowid").pluck().all(owner,mode);
  }
  function entry(operation: string) {
    const row = db.prepare<[string,string,string],Row>(select +
      "AND o.operation=? AND o.state IN ('pending','sending','unknown')").get(owner,mode,runId.parse(operation));
    if (!row || createHash('sha256').update(row.snapshot).digest('hex') !== row.digest) throw new Error('Missing proof');
    const [who, scope, revision, raw] = JSON.parse(row.snapshot);
    const item = commDetail.parse({ ...raw, digest: row.digest });
    if (who !== owner || scope !== mode || item.id !== row.thread || row.version !== item.version ||
        !item.draft || !['draft','failed'].includes(item.status)) throw new Error('Invalid approval');
    const job = commDispatch.parse({ operation, digest: row.digest, target: item.target, text: item.draft });
    return { row, item, job, revision };
  }
  function claim(operation: string, permitted: (job: CommDispatch, item: CommDetail) => boolean, now = Date.now(), policy?: CommLimits,
    available: (target: CommTarget, item: CommDetail) => boolean = () => true) {
    return db.transaction(() => {
      const { row, item, job, revision } = entry(operation);
      const access = auth.access(item.target);
      if (!access.enabled || !permitted(job, item)) return;
      if (row.state !== 'pending') return { action: 'lookup', job } as const;
      const latest = auth.get(item.id);
      const valid = available(job.target,item) && !limits.wait(job.target,policy,now) && access.allowReply && access.revision === revision && latest.status === 'queued' &&
        latest.operation === operation && latest.approvedDigest === job.digest && latest.version === item.version + 1 &&
        latest.source === item.source && latest.runId === item.runId && latest.draft === job.text &&
        JSON.stringify(latest.target) === JSON.stringify(job.target);
      const result = db.prepare("UPDATE runtime.comm_outbox SET state=?,updated_at=? WHERE operation=? AND state='pending'")
        .run(valid ? 'sending' : 'void',now,operation);
      if (!result.changes) throw new Error('Stale operation');
      if (!valid) {
        if (latest.operation === operation) auth.update(item.id, { status: 'review', draft: latest.draft, runId: latest.runId },now);
        return;
      }
      limits.reserve(job.target,operation,now);
      return { action: 'deliver', job } as const;
    }).immediate();
  }
  function settle(operation: string, outcome: CommOutcome, now = Date.now(), action: 'deliver' | 'lookup' = 'lookup') {
    return db.transaction(() => {
      const { item, job, row } = entry(operation);
      if (row.state === 'pending') throw new Error('Not dispatched');
      const pause = typeof outcome === 'object' && 'retryAt' in outcome ? commPause.parse(outcome) : undefined;
      if (pause) limits.pause(operation,pause.retryAt);
      const receipt = typeof outcome === 'string' || pause ? undefined : commReceipt.parse(outcome);
      if (receipt && (receipt.operation !== operation || receipt.digest !== job.digest ||
          JSON.stringify(receipt.target) !== JSON.stringify(job.target))) throw new Error('Wrong confirmation');
      // Only the original call can prove that a rate-limited delivery never started.
      const declined = outcome === 'failed' || (pause && action === 'deliver' && row.state === 'sending');
      const status = receipt ? 'sent' : declined ? 'failed' : 'unknown';
      const latest = auth.get(item.id);
      const changed = db.prepare('UPDATE runtime.comm_outbox SET state=?,updated_at=?,receipt=? WHERE operation=? AND state=?')
        .run(receipt ? 'confirmed' : status,now,receipt ? JSON.stringify(receipt) : null,operation,row.state);
      if (changed.changes !== 1) throw new Error('Stale outcome');
      if (receipt) auth.echo({ target: job.target, operation, externalId: receipt.message, at: receipt.at,
        author: job.target.channel === 'mattermost' && job.target.sender === 'bot' ? 'Бот проекта' : 'Вы',
        actor: job.target.channel === 'mattermost' && job.target.sender === 'bot' ? 'flow-bot' : 'me',
        text: job.text, subject: item.subject, self: true, revision: 1, kind: 'message' },now);
      if (latest.operation === operation && latest.approvedDigest === job.digest &&
          (latest.status === 'queued' || latest.status === 'unknown') && (status !== 'unknown' || latest.status !== status)) {
        if ((latest.previous || latest.posts.findLast(p => !p.self)?.kind === 'deleted') && status !== 'unknown') {
          // Confirmation belongs to the earlier question. Keep the newer one open.
          auth.update(item.id, latest.posts.findLast(p => !p.self)?.kind === 'deleted' ? { status: 'removed' } :
            { status: 'review', previous: latest.previous, draft: latest.draft, runId: latest.runId }, now);
        } else auth.update(item.id, { status, operation, approvedDigest: job.digest, receipt, draft: item.draft,
          runId: item.runId, analysis: item.analysis },now);
      }
      if (!(row.state === 'unknown' && status === 'unknown'))
        db.prepare("INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES(?,'system',?,?,?)")
          .run(now, 'comm.' + status, item.id, JSON.stringify([operation, job.digest]));
      return auth.get(item.id);
    }).immediate();
  }
  return { pending, claim, settle, wait: limits.wait };
}
