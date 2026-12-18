import { randomUUID } from 'node:crypto';
import { workflowAnswer, type Verification, type WorkflowAnswer, type WorkflowTask, type RunSummary, type NodeResult } from '@flow/shared';
import { createSampleWorktree, type SampleWorktree } from './worktree.js';
import type { RunOptions, StepContext } from './queue.js';

export interface WorkResult {
  branch: string;
  round: number;
  diff: string;
  tests: string[];
  report: string;
  verification?: Verification;
  review?: string;
}
export interface ScreenRequest { card: string; thread: string; digest: string }
export interface RehearsalOptions {
  home: string;
  agent: (task: WorkflowTask, signal: AbortSignal) => Promise<WorkflowAnswer>;
  permission?: (run: RunSummary, signal: AbortSignal) => Promise<ScreenRequest | undefined>;
  verify?: (run: RunSummary, round: number, permission: ScreenRequest, signal: AbortSignal) => Promise<Verification>;
  approval: (run: RunSummary, work: WorkResult) => Promise<void>;
  decision: (run: RunSummary) => { choice: 'approved' | 'return' | 'rejected'; comment?: string };
  cleanup?: (run: RunSummary) => Promise<void>;
}
interface Job {
  tree: SampleWorktree;
  permission?: ScreenRequest;
  work: WorkResult;
  phase: 'develop' | 'review' | 'return' | 'accepted' | 'verified' | 'waiting' | 'approved' | 'rejected';
  comment?: string;
}

export function rehearsal(options: RehearsalOptions) {
  const jobs = new Map<string, Job>();

  async function cleanup(run: RunSummary) {
    const job = jobs.get(run.id);
    jobs.delete(run.id);
    try { await job?.tree.close(); }
    finally { await options.cleanup?.(run); }
  }

  async function execute({ run, request, signal }: StepContext) {
    const runId = run.id;
    const job = jobs.get(runId);
    const result: NodeResult = { runId, outcome: 'next' };
    signal.throwIfAborted();
    if (request.kind === 'checkout') {
      if (job) throw new Error('Duplicate checkout');
      const tree = await createSampleWorktree(options.home, runId);
      jobs.set(runId, {
        tree, phase: 'develop', work: { branch: tree.branch, round: 0, diff: '', tests: [], report: '' },
      });
      return { result };
    }
    if (!job) throw new Error('Missing worktree');
    const { work, tree } = job;
    switch (request.kind) {
      case 'develop':
      case 'review': {
        const writing = request.kind === 'develop';
        if (writing ? !['develop', 'return'].includes(job.phase) : job.phase !== 'review') throw new Error('Wrong agent');
        const round = writing ? work.round + 1 : work.round;
        if (round > 3) throw new Error('Review round limit');
        const role = writing ? 'developer' : 'reviewer';
        const answer = workflowAnswer.parse(await options.agent({
          runId, threadId: randomUUID(), role, round, comment: job.comment,
        }, signal));
        signal.throwIfAborted();
        if (answer.model !== 'replay-' + role || writing !== (answer.outcome === 'fix')) throw new Error('Invalid agent answer');
        if (writing) {
          const { diff, tests } = await tree.apply(round);
          Object.assign(work, { diff, tests, round, report: answer.report, review: undefined });
          result.diff = diff;
          job.phase = 'review';
        } else {
          if (answer.outcome === 'return' && round >= 3) throw new Error('Review round limit');
          work.review = answer.report;
          job.phase = answer.outcome === 'accept' ? 'accepted' : 'return';
          job.comment = job.phase === 'return' ? answer.report : undefined;
          if (job.phase === 'return') result.outcome = 'return';
        }
        result.report = answer.report;
        return { result, meta: { model: answer.model, threadId: answer.threadId, summary: answer.report } };
      }
      case 'permission':
        if (job.phase !== 'accepted') throw new Error('Review required');
        job.permission = await options.permission?.(run, signal);
        if (!job.permission) result.outcome = 'skipped';
        return { result, meta: { summary: 'Доступ к окну не запрашивался.' } };
      case 'verify': {
        if (job.phase !== 'accepted') throw new Error('Review required');
        const permission = job.permission;
        job.permission = undefined;
        work.verification = permission && options.verify ? await options.verify(run, work.round, permission, signal) :
          { mode: 'skipped', message: 'Computer Use недоступен. Проверка в браузере пропущена.', screenshots: [] };
        job.phase = 'verified';
        if (work.verification.mode === 'skipped') result.outcome = 'skipped';
        return { result, meta: { threadId: permission?.thread, summary: work.verification.message } };
      }
      case 'approval':
        if (job.phase !== 'verified') throw new Error('Review required');
        await options.approval(run, structuredClone(work));
        job.phase = 'waiting';
        return { result };
      case 'decision': {
        if (job.phase !== 'waiting') throw new Error('No pending approval');
        const { choice, comment } = options.decision(run);
        job.comment = comment;
        job.phase = choice;
        result.outcome = choice;
        return { result };
      }
      case 'cleanup':
        if (!['approved', 'rejected'].includes(job.phase)) throw new Error('Missing decision');
        await tree.close();
        return { result };
      default: throw new Error('Unavailable operation');
    }
  }
  return {
    execute, cleanup,
    authorize: ({ run, request }) => {
      const job = jobs.get(run.id);
      if (request.kind === 'decision') return job?.phase === 'waiting';
      return !['publish', 'draft'].includes(request.kind);
    },
    validateCompletion: (run, steps) => run.workflowId === 'engine-check' || steps.at(-1)?.kind === 'cleanup',
  } satisfies Pick<RunOptions, 'execute' | 'cleanup' | 'authorize' | 'validateCompletion'>;
}
