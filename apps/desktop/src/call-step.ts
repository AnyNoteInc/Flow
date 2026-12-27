import type { StepReport, Storage } from '@flow/db';
import type { RunQueue } from '@flow/engine';
import type { Redactor } from '@flow/logging';
import { whenParked } from './browser-step';
import { callNews, type Decided } from './stored-calls';

// S8-06: an agent of a process that asked for a call on a server. n8n parks the execution, so that the run does not hold a
// slot; the person decides, the core makes the calls, and the agent finishes its step with what came of them. Cards do not
// outlive the application, so a restart interrupts such a run, as it does one that waits for an approval.

export interface CallStepOptions {
  db: Storage;
  queue: () => RunQueue | undefined;
  /** The calls of a run the person has not answered yet, or that are being made. */
  calls: { waiting: (runId: string) => string[]; drop: (runId: string) => void };
  /** The answer goes to the run past the queue, which cleans the others. */
  redactor: Redactor;
  log: (level: 'info' | 'warn', event: string, message: string, run: string) => void;
}
/** How often one step may ask again. */
const turns = 6;

export function callSteps({ db, queue, calls, redactor, log }: CallStepOptions) {
  const news = new Map<string, Decided[]>();
  const waiters = new Map<string, () => void>();

  async function answers(runId: string, signal: AbortSignal) {
    while (calls.waiting(runId).length) {
      signal.throwIfAborted();
      await new Promise<void>(resolve => { waiters.set(runId, resolve); signal.addEventListener('abort', () => resolve(), { once: true }); });
    }
    signal.throwIfAborted();
    const found = news.get(runId) ?? [];
    news.delete(runId);
    return found.map(item => callNews(item).text);
  }
  const pending = (runId: string) => !!calls.waiting(runId).length || news.has(runId);

  async function go(runId: string, next: (news: string[]) => Promise<StepReport>, signal: AbortSignal) {
    try {
      let meta: StepReport = {};
      for (let turn = 0; pending(runId); turn++) {
        if (turn === turns) throw new Error('Too many turns');
        meta = await next(await answers(runId, signal));
        signal.throwIfAborted();
      }
      await whenParked(db, queue, runId, signal);
      const output = meta.output && redactor.text(meta.output), summary = meta.summary && redactor.text(meta.summary).slice(0, 500);
      queue()!.resume(runId, () => db.runs.resume(runId, { ...meta, output, summary }));
      log('info', 'agent.step.done', 'Шаг агента закончен после решений человека', runId);
    } catch {
      if (signal.aborted) return;
      log('warn', 'agent.step.failed', 'Шаг агента не закончен после решений человека', runId);
      try { queue()?.fail(runId); } catch { /* The run has already ended. */ }
    }
  }
  return {
    pending,
    /** The step parks. `next` gives the agent the news and takes its new answer. */
    start(runId: string, next: (news: string[]) => Promise<StepReport>, signal: AbortSignal) { setImmediate(() => { void go(runId, next, signal); }); },
    decided(result: Decided) {
      const { runId } = result.subject;
      if (!runId) return;
      news.set(runId, [...news.get(runId) ?? [], result]);
      waiters.get(runId)?.();
    },
    ended(runId: string) { news.delete(runId); waiters.delete(runId); calls.drop(runId); },
  };
}
export type CallSteps = ReturnType<typeof callSteps>;
