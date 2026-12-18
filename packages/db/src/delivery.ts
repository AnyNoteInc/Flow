import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { delivery, runId, type Delivery, type DeliveryTarget, type RunSummary } from '@flow/shared';
import type { createInboxStore } from './inbox.js';
import type { RunStore } from './runs.js';

type Stage = Delivery['stage'];
type Receipt = { item_id: string; approval_digest: string; step: Stage; result: string };
type Inbox = ReturnType<typeof createInboxStore>;
const stages = ['push', 'mr', 'draft'] as const;

export type AuthorizeDelivery = (run: RunSummary, target: DeliveryTarget, receipt?: Delivery) => void;

export function createDeliveryStore(db: Database.Database, runs: RunStore, inbox: Inbox, authorize?: AuthorizeDelivery) {
  const list = db.prepare<[string], Receipt>(`SELECT item_id,approval_digest,step,result FROM runtime.delivery_steps
    WHERE run_id=? ORDER BY rowid`);
  const save = db.prepare(`INSERT INTO runtime.delivery_steps(run_id,step,item_id,approval_digest,result,created_at)
    VALUES (?,?,?,?,?,?)`);
  const audit = db.prepare(`INSERT INTO runtime.audit_log(ts,actor,action,target,fields) VALUES (?,'system',?,?,?)`);

  function approved(id: string) {
    const run = runs.get(runId.parse(id));
    const record = inbox.latest(id);
    const target = record.content.target;
    if (!authorize || !target || record.choice !== 'approved' || record.content.project !== run.event.project ||
        record.content.issue !== run.event.issue?.shortId) {
      throw new Error('Missing delivery authorization');
    }
    authorize(run, target);
    return { ...record, target, run };
  }

  function validate(rows: Receipt[], proof: ReturnType<typeof approved>) {
    const history: Delivery[] = [];
    for (const row of rows) {
      const item = delivery.parse(JSON.parse(row.result));
      const previous = history.at(-1);
      if (!authorize || item.mode !== runs.mode || row.step !== stages[history.length] || item.stage !== row.step ||
          row.item_id !== proof.itemId || row.approval_digest !== proof.digest ||
          !isDeepStrictEqual(item.target, proof.target) || (previous && previous.commit !== item.commit) ||
          (item.stage === 'draft' && (previous?.stage !== 'mr' || !isDeepStrictEqual(previous.mr, item.mr) ||
            item.text !== proof.content.draft + '\n\n' + item.mr.url))) {
        throw new Error('Delivery receipt mismatch');
      }
      authorize(proof.run, proof.target, item);
      history.push(item);
    }
    return history;
  }

  function read(id: string) {
    const rows = list.all(runId.parse(id));
    if (!rows.length) return;
    return validate(rows, approved(id)).at(-1);
  }

  // Only synchronous, side-effect-free local receipts are accepted here.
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
      audit.run(now, runs.mode + '.' + step, id, JSON.stringify([proof.itemId, digest, result.commit]));
      return result as Extract<Delivery, { stage: S }>;
    }).immediate();
  }
  function drafts() {
    return db.prepare<[string], { runId: string }>(`SELECT d.run_id AS runId FROM runtime.delivery_steps d
      JOIN runtime.runs r ON r.id=d.run_id AND r.mode=? AND r.history_pruned_at IS NULL WHERE d.step='draft' ORDER BY d.rowid DESC LIMIT 100`)
      .all(runs.mode).map(({ runId }) => {
        const result = read(runId);
        if (result?.stage !== 'draft') throw new Error('Missing draft');
        return { runId, result };
      });
  }
  return { approved, read, once, drafts };
}
