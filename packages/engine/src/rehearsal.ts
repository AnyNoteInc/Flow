import { createHash, randomUUID } from 'node:crypto';
import { reviewPayload, workflowAnswer, type ProposedFile, type WorkspaceLocation, type Verification, type WorkflowAnswer, type WorkflowTask, type RunSummary, type NodeResult } from '@flow/shared';
import { createSampleWorktree, removeStrandedSample, sampleIds } from './worktree.js';
import type { RunOptions, StepContext } from './queue.js';

export interface WorkResult {
  branch: string;
  round: number;
  diff: string;
  tests: string[];
  report: string;
  verification?: Verification;
  review?: string;
  proof?: { author: string; reviewer: string; digest: string };
}
export interface ScreenRequest { card: string; thread: string; digest: string }
/** The worktree of a run: the recorded sample, or a company repository outside the test profile (S6-17.3d2). */
export interface RunWorktree {
  path: string;
  branch: string;
  apply(round: number, proposal?: ProposedFile, authorize?: () => void): Promise<{ diff: string; tests: string[] }>;
  verifyDiff(proposed: string): Promise<void>;
  /** Commits exactly the approved diff; a company repository commits it in GitLab under the key of the delivery (S6-17.4). */
  commit(approvedDiff: string, authorize?: () => void, key?: string): Promise<string>;
  close(): Promise<void>;
}
export interface RehearsalOptions {
  home: string;
  workspace?: () => WorkspaceLocation | undefined;
  /** Outside the test profile: the run's worktree of a company repository, and the cleanup of one left by a crash. */
  worktree?: (run: RunSummary, workspace: WorkspaceLocation) => Promise<RunWorktree>;
  stranded?: (run: RunSummary) => Promise<void>;
  session?: () => () => void;
  guard?: (run: RunSummary, role: WorkflowTask['role']) => () => void;
  agent: (task: WorkflowTask, signal: AbortSignal) => Promise<WorkflowAnswer>;
  permission?: (run: RunSummary, signal: AbortSignal, work?: WorkResult) => Promise<ScreenRequest | undefined>;
  verify?: (run: RunSummary, round: number, permission: ScreenRequest, signal: AbortSignal, workspace: WorkspaceLocation, guard: () => Promise<void>) => Promise<Verification>;
  approval: (run: RunSummary, work: WorkResult) => Promise<void>;
  decision: (run: RunSummary) => { choice: 'approved' | 'return' | 'rejected'; comment?: string; digest?: string };
  delivery?: {
    publish: (run: RunSummary, work: WorkResult, tree: RunWorktree, digest: string, signal: AbortSignal, guard?: () => void) => Promise<string>;
    draft: (run: RunSummary, digest: string) => string;
  };
  cleanup?: (run: RunSummary) => Promise<void>;
}
interface Job {
  workspace: WorkspaceLocation;
  threads: Set<string>;
  session?: () => void;
  author?: string;
  authorCheck?: () => void;
  reviewCheck?: () => void;
  tree: RunWorktree;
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
      else if (run.workflowId === 'sentry-fix') await (options.stranded ? options.stranded(run) : removeStrandedSample(options.home, run.id));
    }
    finally { await options.cleanup?.(run); }
  }

  function receipt(job: Job, run: string) {
    if (!job.author) throw new Error('No author');
    const evidence = { author: job.author, diff: job.work.diff, tests: [...job.work.tests] };
    return { evidence, digest: createHash('sha256').update(reviewPayload(run, job.work.round, evidence)).digest('hex') };
  }
  async function checkReviewed(id: string, expected?: string) {
    const job = jobs.get(id);
    const diff = expected ?? job?.work.diff;
    if (!job || !job.work.proof || !job.work.review || diff !== job.work.diff ||
        job.work.proof.digest !== receipt(job, id).digest) throw new Error('Unreviewed changes');
    const proof = job.work.proof, phase = job.phase;
    try {
      await job.tree.verifyDiff(diff);
      if (job.work.proof !== proof || job.phase !== phase || jobs.get(id) !== job) throw new Error('Review superseded');
      job.session?.(); job.authorCheck?.(); job.reviewCheck?.();
    }
    catch (error) {
      if (job.work.proof === proof && job.phase === phase && jobs.get(id) === job) {
        job.work.review = undefined;
        job.work.proof = undefined;
      }
      throw error;
    }
  }

  async function execute({ run, request, signal }: StepContext) {
    const runId = run.id;
    const job = jobs.get(runId);
    const result: NodeResult = { runId, outcome: 'next' };
    signal.throwIfAborted();
    if (request.kind === 'checkout') {
      if (job) throw new Error('Duplicate checkout');
      const session = options.session?.();
      const workspace = options.workspace?.() ?? 'workspace';
      const tree: RunWorktree = options.worktree ? await options.worktree(run, workspace) : await createSampleWorktree(options.home, runId, workspace);
      jobs.set(runId, {
        tree, workspace, session, threads: new Set(), phase: 'develop', work: { branch: tree.branch, round: 0, diff: '', tests: [], report: '' },
      });
      return { result };
    }
    if (!job) throw new Error('Missing worktree');
    job.session?.();
    const { work, tree } = job;
    switch (request.kind) {
      case 'develop':
      case 'review': {
        const writing = request.kind === 'develop';
        if (writing ? !['develop', 'return'].includes(job.phase) : job.phase !== 'review') throw new Error('Wrong agent');
        const round = writing ? work.round + 1 : work.round;
        if (round > 3) throw new Error('Review round limit');
        const role = writing ? 'developer' : 'reviewer';
        const access = options.guard?.(run, role);
        if (!writing) job.authorCheck?.();
        const before = writing ? undefined : receipt(job, runId);
        if (before) await tree.verifyDiff(before.evidence.diff);
        signal.throwIfAborted();
        const answer = workflowAnswer.parse(await options.agent({
          ...(before && { evidence: before.evidence }),
          runId, threadId: randomUUID(), role, round, comment: job.comment, workspace: job.workspace,
        }, signal));
        signal.throwIfAborted();
        if (job.threads.has(answer.threadId) || writing !== (answer.outcome === 'fix') || answer.outcome === 'reject')
          throw new Error('Invalid or rejected agent result');
        job.session?.(); access?.();
        job.threads.add(answer.threadId);
        if (writing) {
          job.author = answer.threadId;
          job.authorCheck = access;
          job.reviewCheck = undefined;
          const { diff, tests } = await tree.apply(round, answer.patch, () => { signal.throwIfAborted(); job.session?.(); access?.(); });
          access?.();
          signal.throwIfAborted();
          Object.assign(work, { diff, tests, round, report: answer.report, review: undefined, proof: undefined, verification: undefined });
          result.diff = diff;
          job.phase = 'review';
        } else {
          if (!before || before.digest !== answer.reviewed || answer.threadId === before.evidence.author)
            throw new Error('Unrelated review');
          await tree.verifyDiff(before.evidence.diff);
          signal.throwIfAborted();
          job.session?.(); access?.(); job.authorCheck?.();
          job.reviewCheck = access;
          if (answer.outcome === 'accept') work.proof = {
            author: before.evidence.author, reviewer: answer.threadId, digest: before.digest,
          };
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
        await checkReviewed(runId, work.diff);
        signal.throwIfAborted();
        job.permission = await options.permission?.(run, signal, structuredClone(work));
        if (!job.permission) result.outcome = 'skipped';
        return { result, meta: { summary: 'Доступ к окну не запрашивался.' } };
      case 'verify': {
        if (job.phase !== 'accepted') throw new Error('Review required');
        await checkReviewed(runId, work.diff);
        signal.throwIfAborted();
        const permission = job.permission;
        job.permission = undefined;
        work.verification = permission && options.verify ? await options.verify(run, work.round, permission, signal, job.workspace, () => checkReviewed(runId, work.diff)) :
          { mode: 'skipped', message: 'Computer Use недоступен. Проверка в браузере пропущена.', screenshots: [] };
        job.phase = 'verified';
        if (work.verification.mode === 'skipped') result.outcome = 'skipped';
        return { result, meta: { threadId: permission?.thread, summary: work.verification.message } };
      }
      case 'approval':
        if (job.phase !== 'verified') throw new Error('Review required');
        await checkReviewed(runId, work.diff);
        signal.throwIfAborted();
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
        await checkReviewed(runId, work.diff);
        signal.throwIfAborted();
        const summary = await options.delivery.publish(run, structuredClone(work), tree, job.digest, signal, () => {
          signal.throwIfAborted(); job.session?.(); job.authorCheck?.(); job.reviewCheck?.();
        });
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
    expiredSessions() {
      return [...jobs].flatMap(([id, job]) => {
        try { job.session?.(); return []; } catch { return [id]; }
      });
    },
    checkSession(id: string) {
      const job = jobs.get(id);
      if (!job) throw new Error('No live job');
      job.session?.();
    },
    execute, cleanup, checkReviewed, recoveryIds: () => sampleIds(options.home),
    authorize: ({ run, request }) => {
      const job = jobs.get(run.id);
      if (request.kind === 'decision') return job?.phase === 'waiting';
      if (request.kind === 'publish') return !!options.delivery && job?.phase === 'approved' && !!job.digest;
      if (request.kind === 'draft') return !!options.delivery && job?.phase === 'published' && !!job.digest;
      return true;
    },
    validateCompletion: (run, steps) => run.workflowId === 'engine-check' || steps.at(-1)?.kind === 'cleanup',
  } satisfies { checkReviewed: typeof checkReviewed; checkSession(id: string): void; expiredSessions(): string[] } & Pick<RunOptions, 'execute' | 'cleanup' | 'recoveryIds' | 'authorize' | 'validateCompletion'>;
}
