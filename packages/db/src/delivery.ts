import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { delivery, replayIssue, replayMrTitle, replayTarget, runId, type Delivery } from '@flow/shared';
import type { createInboxStore } from './inbox.js';
import type { RunStore } from './runs.js';

type Stage = Delivery['stage'];
type Receipt = { item_id: string; approval_digest: string; step: Stage; result: string };
type Inbox = ReturnType<typeof createInboxStore>;
const stages = ['push', 'mr', 'draft'] as const;

export function createDeliveryStore(db: Database.Database, runs: RunStore, inbox: Inbox) {
  const list = db.prepare<[string], Receipt>(`SELECT item_id,approval_digest,step,result FROM runtime.delivery_steps
    WHERE run_id=? ORDER BY rowid`);
  const save = db.prepare(`INSERT INTO runtime.delivery_steps(run_id,step,item_id,approval_digest,result,created_at)
    VALUES (?,?,?,?,?,?)`);
  const audit = db.prepare(`INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES (?,'system',?,?,?)`);

  function approved(id: string) {
    const run = runs.get(runId.parse(id));
    const record = inbox.latest(id);
    const target = replayTarget(id);
    if (run.workflowId !== 'sentry-fix' || run.event.source !== 'sentry' || run.event.project !== 'billing' ||
        record.choice !== 'approved' || record.content.project !== run.event.project ||
        !replayIssue.safeParse(record.content.issue).success || record.content.issue !== run.event.issue?.shortId ||
        record.content.issue !== 'PAY-' + run.event.issue.externalId || !isDeepStrictEqual(record.content.target, target)) {
      throw new Error('Missing delivery authorization');
    }
    return { ...record, target };
  }

  function validate(rows: Receipt[], proof: ReturnType<typeof approved>) {
    const history: Delivery[] = [];
    for (const row of rows) {
      const item = delivery.parse(JSON.parse(row.result));
      const previous = history.at(-1);
      if (row.step !== stages[history.length] || item.stage !== row.step ||
          row.item_id !== proof.itemId || row.approval_digest !== proof.digest ||
          !isDeepStrictEqual(item.target, proof.target) || (previous && previous.commit !== item.commit) ||
          (item.stage !== 'push' && item.mr.title !== replayMrTitle(proof.content.issue)) ||
          (item.stage === 'draft' && (previous?.stage !== 'mr' || !isDeepStrictEqual(previous.mr, item.mr) ||
            item.text !== proof.content.draft + '\n\n' + item.mr.url))) {
        throw new Error('Delivery receipt mismatch');
      }
      history.push(item);
    }
    return history;
  }

  function read(id: string) {
    const rows = list.all(runId.parse(id));
    if (!rows.length) return;
    return validate(rows, approved(id)).at(-1);
  }

  // Synchronous callbacks only: a replay response has no external side effects.
  // Never hold this transaction open across a real provider request.
  function once<S extends Stage>(id: string, digest: string, step: S,
    record: (prior: Delivery | undefined) => Extract<Delivery, { stage: S }>) {
    return db.transaction(() => {
      const proof = approved(id);
      if (proof.digest !== digest) throw new Error('Unrelated approval');
      const rows = list.all(id);
      const history = validate(rows, proof);
      const existing = history.find(item => item.stage === step);
      if (existing) return existing as Extract<Delivery, { stage: S }>;
      const active = runs.activeStep(id);
      if (runs.get(id).status !== 'running' || active?.status !== 'running' ||
          active.kind !== (step === 'draft' ? 'draft' : 'publish') || stages[rows.length] !== step) {
        throw new Error('Unexpected delivery step');
      }
      const result = delivery.parse(record(history.at(-1)));
      const json = JSON.stringify(result);
      validate([...rows, { step, item_id: proof.itemId, approval_digest: digest, result: json }], proof);
      const now = Date.now();
      save.run(id, step, proof.itemId, digest, json, now);
      audit.run(now, 'replay.' + step, id, JSON.stringify([proof.itemId, digest, result.commit]));
      return result as Extract<Delivery, { stage: S }>;
    }).immediate();
  }
  function drafts() {
    return db.prepare<[], { runId: string }>(`SELECT d.run_id AS runId FROM runtime.delivery_steps d
      JOIN runtime.runs r ON r.id=d.run_id AND r.mode='replay' WHERE d.step='draft' ORDER BY d.rowid DESC LIMIT 100`)
      .all().map(({ runId }) => {
        const result = read(runId);
        if (result?.stage !== 'draft') throw new Error('Missing draft');
        return { runId, result };
      });
  }
  return { approved, read, once, drafts };
}
