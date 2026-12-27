import type { ReplyWaits } from './reply-wait';
import type { StepReport } from '@flow/db';
import type { RunOptions, StepContext } from '@flow/engine';
import { dailyMailId, graphOperation, isDailyMail, mailSource, stepSource, type GraphNode, type ObservedFacts, type Presets, type ReplyOutcome, type RunStep, type SourceKind, type RunSummary, type VersionedWorkflow } from '@flow/shared';
import type { dailyMail } from './daily-mail';
import type { RoleBindings } from './role-bindings';
import type { WorkflowCatalog } from './workflow-catalog';
import { expectedNode, localSummary, type GraphAgent } from './summary';
import { graphSteps } from './graph-steps';
import type { BrowserSteps } from './browser-step';
import type { CallSteps } from './call-step';

/** What the steps outside the test profile read, and where their result goes. */
export interface LiveData {
  /** What the observation of a wait step found, for the steps after it (S8-10). */
  found: (run: string) => { title: string; facts?: ObservedFacts } | undefined;
  mail?: ReturnType<typeof dailyMail>;
  /** Offers the result of a run to the memory of its process and says what became of it (S8-11). */
  note: (run: RunSummary, plan: VersionedWorkflow, report: string) => string;
}

// Keep the precise plan with a started run even when the deployment switches.
// The execution ID and installed n8n workflow are independently bound by the queue.
export function graphRuns(catalog: WorkflowCatalog | undefined, agent: GraphAgent, privateInput: (run: RunSummary) => string | undefined,
  registerWait: ReplyWaits['register'], profiles: (run: string) => Presets | undefined, available: (source: SourceKind) => boolean,
  bindings: RoleBindings | undefined, live: LiveData | undefined, browser?: () => BrowserSteps | undefined,
  /** The whole answer of a step; the run itself keeps the first 500 characters (S8-11). */
  full?: (run: string, step: string) => string | undefined, calls?: CallSteps) {
  interface Summary {
    apply(node: GraphNode, signal: AbortSignal, response?: ReplyOutcome, news?: string[]): Promise<StepReport & { summary: string }>;
    restore?(steps: RunStep[]): void;
    result(): { sent: 0 };
  }
  type Context = { plan: VersionedWorkflow; summary: Summary; browsed?: boolean };
  const jobs = new Map<string, Context>();
  function start(plan: VersionedWorkflow, run: RunSummary, message?: string): Context {
    if (run.workflowId === dailyMailId) {
      if (!live?.mail || !isDailyMail(plan.graph)) throw new Error('Mail unavailable');
      return { plan, summary: live.mail.forRun(run) };
    }
    if (!catalog || catalog.removed(plan.graph)) throw new Error('Removed steps');
    if (mailSource(plan.graph)) {
      if (!live?.mail) throw new Error('Mail unavailable');
      // S8-11: the agents of a process with letters run without the job of the run: no tools, no memory, no role files.
      const preset = profiles(run.id);
      return { plan, summary: graphSteps({ agent: (task, signal) => agent(task, signal), run,
        letters: live.mail.letters(run), note: report => live.note(run, plan, report), ...(preset && { presets: preset }) }) };
    }
    const target = bindings?.forGraph(agent, plan.graph) ?? agent;
    const preset = profiles(run.id);
    const atStart = bindings && (() => bindings.configuration(plan.graph, preset).presets);
    const step: GraphAgent = (task, signal) =>
      target(task, signal, { runId: run.id, workflowId: run.workflowId, memory: plan.graph.memory !== false, ...((context.browsed || live?.found(run.id)) && { external: true }) });
    const context: Context = { plan, summary: live
      ? graphSteps({ agent: step, run, found: () => live.found(run.id), note: report => live.note(run, plan, report), ...(preset && { presets: preset }),
        ...(atStart && { atStart }), ...(message && { message }) })
      : localSummary(step, message, preset, atStart) };
    return context;
  }
  const whole = (run: string, steps: StepContext['previous']) => steps.map(step => ({ ...step, summary: full?.(run, step.id) ?? step.summary }));
  function restore(job: Context, steps: StepContext['previous']) {
    if (!job.summary.restore || !steps.some(step => step.kind === 'browser' && step.status === 'completed'))
      throw new Error('Lost graph context');
    job.summary.restore(whole(steps[0]!.runId, steps));
    job.browsed = true;
  }
  function resolve({ run, request, previous }: StepContext) {
    if (!run.version || !catalog || previous[0]?.kind !== 'dispatch') throw new Error('Missing graph version');
    const message = privateInput(run);
    const job = jobs.get(run.id) ?? start(catalog.version(run.workflowId, run.version.revision), run, message);
    // S7-09: a run that a restart left on its browser step goes on in the same execution. Its steps before the browser
    // step are done; what the next steps need of them is what the run kept.
    if (!jobs.has(run.id) && previous.length !== 1) restore(job, previous);
    const node = expectedNode(job.plan, run.version, previous.length - 1, request);
    const source = stepSource(node);
    if (source && !available(source)) throw new Error('Access revoked');
    return { job, node };
  }
  return {
    authorize(ctx) {
      try { resolve(ctx); return true; } catch { return false; }
    },
    async execute(ctx) {
      const { job, node } = resolve(ctx);
      jobs.set(ctx.run.id, job);
      // The browser step works outside of the summary: what it reported goes to the next steps (S8-11).
      if (live && !job.browsed && ctx.previous.at(-1)?.kind === 'browser') restore(job, ctx.previous);
      if (node.type === 'browser') {
        const steps = browser?.();
        if (!steps || ctx.request.preview) throw new Error('No browser');
        await steps.start(ctx);
        return { result: { runId: ctx.run.id, outcome: 'next' } };
      }
      const meta = await job.summary.apply(node, ctx.signal, ctx.request.response);
      if (node.type === 'agent' && calls?.pending(ctx.run.id)) {
        calls.start(ctx.run.id, news => job.summary.apply(node, ctx.signal, undefined, news), ctx.signal);
        return { result: { runId: ctx.run.id, outcome: 'waiting' } };
      }
      if (node.type === 'wait') registerWait(ctx, node);
      return { result: { runId: ctx.run.id, outcome: 'next' }, meta };
    },
    validateCompletion(run: RunSummary, steps) {
      let job = jobs.get(run.id);
      // After a restart on a browser step that is the last one, no other step has brought the context back.
      if (!job && run.version && catalog) try {
        const fresh = start(catalog.version(run.workflowId, run.version.revision), run, privateInput(run));
        restore(fresh, steps);
        job = fresh;
      } catch { return false; }
      if (!job || steps.length !== job.plan.graph.nodes.length + 1 || !job.plan.graph.nodes.every((node, i) =>
        steps[i + 1]?.nodeId === node.id && steps[i + 1]?.kind === graphOperation(node) && steps[i + 1]?.status === 'completed'))
        return false;
      try { return job.summary.result().sent === 0; } catch { return false; }
    },
    async cleanup(run) { jobs.delete(run.id); calls?.ended(run.id); },
  } satisfies Pick<RunOptions, 'authorize' | 'execute' | 'validateCompletion' | 'cleanup'>;
}
