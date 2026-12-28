import type Database from 'better-sqlite3';
import { browserStepPhase, browserStepRecord, runId, type BrowserStepPhase, type BrowserStepRecord } from '@flow/shared';

// S7-09: the browser steps of process runs (schema in @flow/shared, `browserStepRecord`).
const row = browserStepRecord;
type BrowserStepRow = BrowserStepRecord;
type BrowserPhase = BrowserStepPhase;
const browserPhase = browserStepPhase;
const columns = (table = '') => ['step_id AS stepId', 'run_id AS runId', 'node_id AS nodeId', 'execution_id AS executionId',
  'workflow', 'graph_digest AS graphDigest', 'resume_cipher AS resumeCipher', 'phase', 'attempts'].map(item => table + item).join(', ');

export function browserStepStore(db: Database.Database, mode: string) {
  const parse = (value: unknown) => row.parse(value);
  return {
    /** The step began in n8n: its execution waits for the core from now on. */
    begin(input: Omit<BrowserStepRow, 'phase' | 'attempts'>) {
      const value = row.parse({ ...input, phase: 'open', attempts: 1 });
      const now = Date.now();
      db.transaction(() => {
        if (!db.prepare(`SELECT 1 FROM runtime.steps s JOIN runtime.runs r ON r.id=s.run_id WHERE s.id=? AND s.run_id=?
          AND s.node_id=? AND s.kind='browser' AND r.mode=? AND r.execution_id=? AND r.graph_digest=?`)
          .get(value.stepId, value.runId, value.nodeId, mode, value.executionId, value.graphDigest)) throw new Error('Unknown browser step');
        db.prepare(`INSERT INTO runtime.browser_steps(step_id,run_id,node_id,execution_id,workflow,graph_digest,resume_cipher,phase,attempts,
          created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(value.stepId, value.runId, value.nodeId, value.executionId,
          value.workflow, value.graphDigest, value.resumeCipher, value.phase, value.attempts, now, now);
      }).immediate();
      return value;
    },
    get(stepId: string) {
      const found = db.prepare(`SELECT ${columns()} FROM runtime.browser_steps WHERE step_id=?`).get(runId.parse(stepId));
      return found ? parse(found) : undefined;
    },
    /** A sent form stays sent: nothing of the step's work after it takes that back. One on its way is only sent or `unsent`. */
    phase(stepId: string, phase: BrowserPhase) {
      db.prepare(`UPDATE runtime.browser_steps SET phase=?, updated_at=? WHERE step_id=? AND phase NOT IN ('sent','done')
        AND (phase<>'sending' OR ?='sent')`).run(browserPhase.parse(phase), Date.now(), runId.parse(stepId), phase);
    },
    /** The page answered that the form did not go. */
    unsent(stepId: string) {
      db.prepare(`UPDATE runtime.browser_steps SET phase='working', updated_at=? WHERE step_id=? AND phase='sending'`).run(Date.now(), runId.parse(stepId));
    },
    /** Another try after a restart; the step's work starts over, unless its form is sent or was being sent; its execution goes on. */
    retry(stepId: string) {
      return parse(db.prepare(`UPDATE runtime.browser_steps SET attempts=attempts+1,
        phase=CASE WHEN phase IN ('sending','sent') THEN phase ELSE 'open' END, updated_at=? WHERE step_id=?
        RETURNING ${columns()}`).get(Date.now(), runId.parse(stepId)));
    },
    /** The steps a restart left waiting: the run, its execution and the step are all still the ones this row names. */
    stranded(): BrowserStepRow[] {
      return (db.prepare(`SELECT ${columns('b.')}
        FROM runtime.browser_steps b JOIN runtime.runs r ON r.id=b.run_id JOIN runtime.steps s ON s.id=b.step_id
        WHERE r.mode=? AND r.status IN ('running','waiting') AND r.execution_id=b.execution_id AND r.engine_workflow=b.workflow
        AND r.graph_digest=b.graph_digest AND s.status IN ('running','waiting') AND s.kind='browser' AND b.phase<>'done'`).all(mode))
        .map(parse);
    },
    /** The resume address is of no use once the step is over: it goes with it. */
    done(stepId: string) {
      db.prepare(`UPDATE runtime.browser_steps SET phase='done', resume_cipher=X'', updated_at=? WHERE step_id=?`).run(Date.now(), runId.parse(stepId));
    },
    /**
     * Every step of a run that ended in any way (cancelled, failed, given up after restarts): its sealed resume address
     * is erased with it, not only when a step succeeds.
     */
    finishRun(run: string) {
      db.prepare(`UPDATE runtime.browser_steps SET phase='done', resume_cipher=X'', updated_at=? WHERE run_id=? AND
        (phase<>'done' OR length(resume_cipher)>0)`).run(Date.now(), runId.parse(run));
    },
  };
}
export type BrowserStepStore = ReturnType<typeof browserStepStore>;
