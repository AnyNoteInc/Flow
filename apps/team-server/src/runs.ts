import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { TeamRunPhase, TeamStore } from '@flow/db';
import { executionId, nodeRequest, nodeResult, type NodeRequest, type NodeResult } from '@flow/shared';
import type { AgentPool } from './agents.js';
import { runAgeMs, type TeamInboxService } from './inbox.js';
import type { Sealer } from './seal.js';
import type { TeamLogger } from './server.js';

interface EngineApi { request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown): Promise<unknown> }
/** Refusals the node bridge turns into HTTP statuses; the node only learns that the step failed. */
export class StepError extends Error {
  constructor(readonly status: 404 | 409 | 501 | 502, message: string) { super(message); }
}

const engineId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const installed = z.object({
  id: engineId, active: z.boolean(),
  nodes: z.array(z.object({ type: z.string(), parameters: z.record(z.string(), z.unknown()).optional() })),
});
const numeric = z.union([z.string(), z.number()]).transform(String);
const execution = z.object({ id: numeric, workflowId: numeric, status: z.string() });
const accepted = z.object({ executionId: numeric.pipe(executionId) });
const webhookPath = z.string().regex(/^flow-graph-[0-9a-f-]{36}$/);
// What people see of an n8n execution status; other values leave the phase as it was.
const phases: Record<string, TeamRunPhase> = {
  new: 'running', running: 'running', waiting: 'waiting', success: 'completed', error: 'failed', crashed: 'interrupted', canceled: 'cancelled',
};
const refreshMs = 10_000;
const unboundMs = 60_000;
/** A run lives as long as n8n keeps its execution (EXECUTIONS_DATA_MAX_AGE on the stand is 7 days). */
export const runRetentionMs = 7 * 86_400_000;

/**
 * Runs of team workflows. The core starts a run in the applied copy and binds it to the
 * execution n8n names in the webhook answer: nobody else can bind a run. A step of that run
 * comes back from a worker through the node bridge and is checked against the core's own
 * records, not against what the node says: the bound execution, still running in the run's
 * copy, a copy that has not changed, and the prompt from the approved graph. Each step runs
 * one thread; a repeated call is refused.
 */
export function teamRuns(options: { store: TeamStore; api: EngineApi; origin: string; agents: AgentPool; logger: TeamLogger;
  inbox?: TeamInboxService; sealer?: Sealer; transport?: typeof fetch; stepMs?: number; now?: () => number;
  /** The status n8n reports for an execution; undefined when n8n no longer knows it (S5-10). */
  execution?: (id: string) => Promise<string | undefined> }) {
  const { store, api, agents, logger } = options;
  const transport = options.transport ?? fetch;
  const stepMs = options.stepMs ?? 100_000;
  const now = options.now ?? Date.now;

  function applied(workflowId: string) {
    const publication = store.publication(workflowId);
    if (!publication || publication.action !== 'publish' || publication.stage !== 'applied' || !publication.engineId) return undefined;
    return { ...publication, engineId: publication.engineId };
  }

  /**
   * Starts a run of the applied copy through its webhook, as the desktop core does for Solo.
   * A trigger passes its own run id and the event as plain text for the agent (S5-15).
   */
  async function dispatch(workflowId: string, start: { runId?: string; input?: string } = {}) {
    const publication = applied(workflowId);
    if (!publication) throw new StepError(404, 'No applied copy');
    const copy = installed.parse(await api.request('GET', 'workflows/' + engineId.parse(publication.engineId)));
    if (copy.id !== publication.engineId || !copy.active) throw new StepError(409, 'The copy is not active');
    const trigger = copy.nodes.find(node => node.type === 'n8n-nodes-base.webhook');
    const path = webhookPath.parse(trigger?.parameters?.path);
    const runId = start.runId ?? randomUUID();
    store.addRun({ runId, workflowId, revision: publication.version.revision, engineId: publication.engineId, input: start.input });
    try {
      // The event stays in the core: n8n only learns the run id.
      const response = await transport(options.origin + '/webhook/' + path, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new StepError(502, 'The engine did not start the run'); }
      const started = accepted.parse(await response.json());
      if (!store.bindRun(runId, started.executionId)) throw new StepError(409, 'The run cannot be bound');
      logger.log('info', 'team.run.started', 'Прогон запущен на сервере', { source: 'team-server',
        data: { run: runId, workflow: workflowId, revision: publication.version.revision, execution: started.executionId } });
      return { runId, executionId: started.executionId };
    } catch (error) {
      // An unbound run must not wait for an execution to claim it.
      store.failRun(runId);
      logger.log('warn', 'team.run.failed', 'Прогон не запущен', { source: 'team-server', data: { run: runId, workflow: workflowId } });
      throw error;
    }
  }

  /** The dispatcher binds the run after the webhook answers; a fast first step waits for it. */
  async function bound(runId: string, signal: AbortSignal) {
    for (let waited = 0; ; waited += 100) {
      const run = store.run(runId);
      if (!run) throw new StepError(404, 'Unknown run');
      // A run n8n reported as ended takes no more steps, whatever its execution says later.
      if (run.status !== 'started' || !['running', 'waiting'].includes(run.phase) || now() - run.createdAt > runAgeMs)
        throw new StepError(409, 'The run is over');
      if (run.executionId) return { ...run, executionId: run.executionId };
      if (waited >= 30_000) throw new StepError(409, 'The run was never bound');
      await sleep(100, undefined, { signal });
    }
  }

  /** The run as the core knows it, bound to this execution, which n8n confirms is still running in the copy. */
  async function current(request: NodeRequest, signal: AbortSignal) {
    const run = await bound(request.runId, signal);
    if (run.executionId !== request.executionId) throw new StepError(409, 'Another execution holds the run');
    const found = execution.parse(await api.request('GET', 'executions/' + engineId.parse(request.executionId)));
    if (found.id !== request.executionId || found.workflowId !== run.engineId || !['new', 'running'].includes(found.status))
      throw new StepError(409, 'The execution is not running in this copy');
    const publication = applied(run.workflowId);
    if (!publication || publication.engineId !== run.engineId || publication.version.revision !== run.revision)
      throw new StepError(409, 'The copy changed during the run');
    return { run, graph: publication.version.graph };
  }

  /**
   * The approval node stops after an agent step: the card shows that step's report, and the
   * sealed resume address lets the core continue the execution after the decision. The node
   * names no step, so the core takes the first approval whose agent step has finished.
   */
  async function approval(request: NodeRequest, signal: AbortSignal): Promise<NodeResult> {
    if (!options.inbox || !options.sealer) throw new StepError(501, 'Approvals are not configured');
    const { run, graph } = await current(request, signal);
    if (!request.resumeUrl || !options.inbox.resumeAddress(request.resumeUrl, run.executionId))
      throw new StepError(409, 'Unexpected resume address');
    const index = graph.nodes.findIndex((node, i) => node.type === 'approval' && !store.inbox.forStep(run.runId, node.id) &&
      store.step(run.runId, graph.nodes[i - 1]!.id)?.state === 'done');
    const node = graph.nodes[index];
    const before = graph.nodes[index - 1];
    const report = before && store.step(run.runId, before.id)?.report;
    if (!node || !before || !report) throw new StepError(409, 'No approval is due');
    const card = store.inbox.create({ runId: run.runId, nodeId: node.id, title: graph.name,
      content: { kind: 'report', workflow: graph.id, step: before.name, report }, resumeCipher: options.sealer.seal(request.resumeUrl, run.runId) });
    options.inbox.changed();
    logger.log('info', 'team.inbox.created', 'Карточка ждёт решения во «Входящих» команды', { source: 'team-server',
      data: { run: run.runId, card: card.id, node: node.id, sequence: card.sequence } });
    return nodeResult.parse({ runId: run.runId, outcome: 'next' });
  }

  /** After the resume, the decision node learns the outcome once: approved continues, rejected ends the run. */
  async function decision(request: NodeRequest, signal: AbortSignal): Promise<NodeResult> {
    const { run, graph } = await current(request, signal);
    for (const node of graph.nodes) {
      if (node.type !== 'approval') continue;
      const outcome = store.inbox.readDecision(run.runId, node.id);
      if (outcome) {
        logger.log('info', 'team.run.decision', 'Решение передано прогону', { source: 'team-server', data: { run: run.runId, node: node.id, outcome } });
        return nodeResult.parse({ runId: run.runId, outcome });
      }
    }
    throw new StepError(409, 'No decision is due');
  }

  /**
   * Steps that stay inside the core (S5-15). «Сбор событий» stands for the event that started the run:
   * the server has no connection of its own to Sentry (open question 7). «Черновик» keeps the
   * draft as the run's result: the team's channels are not reachable from the server, and sending
   * would need its own decision, so nothing leaves the stand.
   */
  async function internal(request: NodeRequest, signal: AbortSignal): Promise<NodeResult> {
    const { run, graph } = await current(request, signal);
    const node = graph.nodes.find(item => item.id === request.nodeId);
    const expected = request.kind === 'collect' ? 'collect' : 'draft';
    if (node?.type !== expected) throw new StepError(404, 'Unknown step');
    if (!store.claimStep(run.runId, node.id)) throw new StepError(409, 'The step already ran');
    // The event itself stays in the core and goes to the agent step only: n8n keeps just this line.
    const report = node.type === 'collect' ? (run.input ? 'Событие прогона передано шагу агента.' : 'Событий нет: прогон запущен вручную.')
      : 'Черновик для канала ' + node.parameters.channel + ' сохранён на сервере. Отправка не выполнялась.';
    store.finishStep(run.runId, node.id, 'done', report);
    logger.log('info', 'team.run.internal', node.type === 'collect' ? 'Событие прогона передано шагу' : 'Черновик сохранён без отправки',
      { source: 'team-server', data: { run: run.runId, node: node.id, kind: request.kind } });
    return nodeResult.parse({ runId: run.runId, outcome: 'next', report });
  }

  async function step(input: unknown, signal: AbortSignal): Promise<NodeResult> {
    const request = nodeRequest.parse(input);
    if (request.kind === 'approval' && !request.nodeId) return approval(request, signal);
    if (request.kind === 'decision' && !request.nodeId) return decision(request, signal);
    if ((request.kind === 'collect' || (request.kind === 'compose' && !request.response)) && request.nodeId) return internal(request, signal);
    // Other steps need repositories (open question 5) or the team's channels; none runs here yet.
    if (request.kind !== 'agent' || !request.nodeId) throw new StepError(501, 'Step not available on the server');
    const { run, graph } = await current(request, signal);
    const node = graph.nodes.find(item => item.id === request.nodeId);
    if (node?.type !== 'agent') throw new StepError(404, 'Unknown step');
    if (!store.claimStep(run.runId, node.id)) throw new StepError(409, 'The step already ran');
    let state: 'done' | 'failed' = 'failed';
    let report: string | undefined;
    let host: string | undefined;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(stepMs)]);
      const result = await agents.thread({ runId: run.runId, executionId: request.executionId }, {
        role: node.parameters.role, step: node.name, model: node.parameters.model, prompt: node.parameters.prompt,
        input: 'Шаг «' + node.name + '» процесса «' + graph.name + '».' + (run.input ? '\nСобытие: ' + run.input : ''),
      }, deadline);
      host = result.host;
      logger.log(result.outcome === 'done' ? 'info' : 'warn', 'team.run.step', 'Шаг прогона на машине агентов', { source: 'team-server',
        data: { run: run.runId, node: node.id, host: result.host, outcome: result.outcome } });
      if (result.outcome !== 'done' || !result.report) throw new StepError(502, 'The agent did not finish');
      state = 'done';
      report = result.report;
      return nodeResult.parse({ runId: run.runId, outcome: 'next', report: result.report });
    } finally {
      store.finishStep(run.runId, node.id, state, report, host);
    }
  }

  /**
   * Follows open runs in n8n (S5-10): a few per pass, least recently checked first. A run n8n no
   * longer knows (404) was interrupted. An unknown status or a failed question about one
   * execution leaves the run as it was but marks it checked, so it never holds up the others;
   * after a few failures in one pass n8n is taken as unavailable until the next pass.
   */
  let refreshing = false;
  let pruned = now();
  async function refresh(limit = 20) {
    if (!options.execution || refreshing) return 0;
    refreshing = true;
    try { return await pass(limit); } finally { refreshing = false; }
  }
  async function pass(limit: number) {
    let changed = 0;
    let failures = 0;
    // A long-running core forgets old runs too, not only at start.
    if (now() - pruned >= 3_600_000) { store.pruneRuns(runRetentionMs); pruned = now(); }
    // The dispatcher binds a run within its 30 s webhook timeout; a record left by a crash never will be.
    changed += store.abandonRuns(unboundMs);
    // A run that waited past its age can never take a decision any more (S5-13).
    changed += store.interruptAged(now() - runAgeMs);
    for (const run of store.dueRuns(now() - refreshMs, limit)) {
      let status: string | undefined;
      try { status = await options.execution!(run.executionId); } catch {
        store.touchRun(run.runId);
        if (++failures >= 3) break;
        continue;
      }
      const phase = status === undefined ? 'interrupted' : phases[status];
      if (!phase) { store.touchRun(run.runId); continue; }
      const before = store.run(run.runId);
      if (store.setPhase(run.runId, phase) && phase !== 'running' && phase !== 'waiting') {
        changed++;
        logger.log(phase === 'completed' ? 'info' : 'warn', 'team.run.ended', 'Прогон на сервере завершён', { source: 'team-server',
          data: { run: run.runId, workflow: before?.workflowId ?? null, phase } });
      }
    }
    return changed;
  }

  return { dispatch, step, refresh };
}
export type TeamRuns = ReturnType<typeof teamRuns>;
