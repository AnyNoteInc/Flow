import { randomUUID } from 'node:crypto';
import { workflowAnswer, type WorkspaceLocation, type Verification, type WorkflowAnswer, type WorkflowTask, type RunSummary, type NodeResult } from '@flow/shared';
import { createSampleWorktree, removeStrandedSample, sampleIds, type SampleWorktree } from './worktree.js';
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
  workspace?: () => WorkspaceLocation | undefined;
  agent: (task: WorkflowTask, signal: AbortSignal) => Promise<WorkflowAnswer>;
  permission?: (run: RunSummary, signal: AbortSignal) => Promise<ScreenRequest | undefined>;
  verify?: (run: RunSummary, round: number, permission: ScreenRequest, signal: AbortSignal, workspace: WorkspaceLocation) => Promise<Verification>;
  approval: (run: RunSummary, work: WorkResult) => Promise<void>;
  decision: (run: RunSummary) => { choice: 'approved' | 'return' | 'rejected'; comment?: string; digest?: string };
  delivery?: {
    publish: (run: RunSummary, work: WorkResult, tree: SampleWorktree, digest: string, signal: AbortSignal) => Promise<string>;
    draft: (run: RunSummary, digest: string) => string;
  };
  cleanup?: (run: RunSummary) => Promise<void>;
}
interface Job {
  workspace: WorkspaceLocation;
  tree: SampleWorktree;
  permission?: ScreenRequest;
  work: WorkResult;
  phase: 'develop' | 'review' | 'return' | 'accepted' | 'verified' | 'waiting' | 'approved' | 'rejected' | 'published' | 'drafted';
  digest?: string;
  comment?: string;
}

export function rehearsal(options: RehearsalOptions) {
  const jobs = new Map<string, Job>();

  async function cleanup(run: RunSummary) {
    const job = jobs.get(run.id);
    jobs.delete(run.id);
    try {
      if (job) await job.tree.close();
      else if (run.workflowId === 'sentry-fix') await removeStrandedSample(options.home, run.id);
    }
    finally { await options.cleanup?.(run); }
  }

  async function execute({ run, request, signal }: StepContext) {
    const runId = run.id;
    const job = jobs.get(runId);
    const result: NodeResult = { runId, outcome: 'next' };
    signal.throwIfAborted();
    if (request.kind === 'checkout') {
      if (job) throw new Error('Duplicate checkout');
      const workspace = options.workspace?.() ?? 'workspace';
      const tree = await createSampleWorktree(options.home, runId, workspace);
      jobs.set(runId, {
        tree, workspace, phase: 'develop', work: { branch: tree.branch, round: 0, diff: '', tests: [], report: '' },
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
          runId, threadId: randomUUID(), role, round, comment: job.comment, workspace: job.workspace,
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
        work.verification = permission && options.verify ? await options.verify(run, work.round, permission, signal, job.workspace) :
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
        const { choice, comment, digest } = options.decision(run);
        job.digest = choice === 'approved' ? digest : undefined;
        job.comment = comment;
        job.phase = choice;
        result.outcome = choice;
        return { result };
      }
      case 'publish': {
        if (!options.delivery || !job.digest || job.phase !== 'approved') throw new Error('Missing approval');
        const summary = await options.delivery.publish(run, structuredClone(work), tree, job.digest, signal);
        signal.throwIfAborted();
        job.phase = 'published';
        return { result, meta: { summary } };
      }
      case 'draft': {
        if (!options.delivery || !job.digest || job.phase !== 'published') throw new Error('Missing MR');
        const summary = options.delivery.draft(run, job.digest);
        job.phase = 'drafted';
        return { result, meta: { summary } };
      }
      case 'cleanup':
        if (job.phase !== 'rejected' && job.phase !== (options.delivery ? 'drafted' : 'approved')) {
          throw new Error('Missing decision or delivery');
        }
        await tree.close();
        return { result };
      default: throw new Error('Unavailable operation');
    }
  }
  return {
    execute, cleanup, recoveryIds: () => sampleIds(options.home),
    authorize: ({ run, request }) => {
      const job = jobs.get(run.id);
      if (request.kind === 'decision') return job?.phase === 'waiting';
      if (request.kind === 'publish') return !!options.delivery && job?.phase === 'approved' && !!job.digest;
      if (request.kind === 'draft') return !!options.delivery && job?.phase === 'published' && !!job.digest;
      return true;
    },
    validateCompletion: (run, steps) => run.workflowId === 'engine-check' || steps.at(-1)?.kind === 'cleanup',
  } satisfies Pick<RunOptions, 'execute' | 'cleanup' | 'recoveryIds' | 'authorize' | 'validateCompletion'>;
}
