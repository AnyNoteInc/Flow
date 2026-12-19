import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { TeamStore } from '@flow/db';
import { executionId, nodeRequest, nodeResult, type NodeResult } from '@flow/shared';
import type { AgentPool } from './agents.js';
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
/** A run lives as long as n8n keeps its execution (EXECUTIONS_DATA_MAX_AGE on the stand is 7 days). */
export const runRetentionMs = 7 * 86_400_000;
/** A step may arrive only while its run is young; an agent step never waits a day. */
const runAgeMs = 86_400_000;

/**
 * Runs of team workflows. The core starts a run in the applied copy and binds it to the
 * execution n8n names in the webhook answer: nobody else can bind a run. A step of that run
 * comes back from a worker through the node bridge and is checked against the core's own
 * records, not against what the node says: the bound execution, still running in the run's
 * copy, a copy that has not changed, and the prompt from the approved graph. Each step runs
 * one thread; a repeated call is refused.
 */
export function teamRuns(options: { store: TeamStore; api: EngineApi; origin: string; agents: AgentPool; logger: TeamLogger;
  transport?: typeof fetch; stepMs?: number; now?: () => number }) {
  const { store, api, agents, logger } = options;
  const transport = options.transport ?? fetch;
  const stepMs = options.stepMs ?? 100_000;
  const now = options.now ?? Date.now;

  function applied(workflowId: string) {
    const publication = store.publication(workflowId);
    if (!publication || publication.action !== 'publish' || publication.stage !== 'applied' || !publication.engineId) return undefined;
    return { ...publication, engineId: publication.engineId };
  }

  /** Starts a run of the applied copy through its webhook, as the desktop core does for Solo. */
  async function dispatch(workflowId: string) {
    const publication = applied(workflowId);
    if (!publication) throw new StepError(404, 'No applied copy');
    const copy = installed.parse(await api.request('GET', 'workflows/' + engineId.parse(publication.engineId)));
    if (copy.id !== publication.engineId || !copy.active) throw new StepError(409, 'The copy is not active');
    const trigger = copy.nodes.find(node => node.type === 'n8n-nodes-base.webhook');
    const path = webhookPath.parse(trigger?.parameters?.path);
    const runId = randomUUID();
    store.addRun({ runId, workflowId, revision: publication.version.revision, engineId: publication.engineId });
    try {
      // TODO(S5-15): runs start from relay events; the event becomes the run's input.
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
      if (run.status !== 'started' || now() - run.createdAt > runAgeMs) throw new StepError(409, 'The run is over');
      if (run.executionId) return { ...run, executionId: run.executionId };
      if (waited >= 30_000) throw new StepError(409, 'The run was never bound');
      await sleep(100, undefined, { signal });
    }
  }

  async function step(input: unknown, signal: AbortSignal): Promise<NodeResult> {
    const request = nodeRequest.parse(input);
    // TODO(S5-08): approval and permission steps; other steps need repositories (open question 5).
    if (request.kind !== 'agent' || !request.nodeId) throw new StepError(501, 'Step not available on the server');
    const run = await bound(request.runId, signal);
    if (run.executionId !== request.executionId) throw new StepError(409, 'Another execution holds the run');
    // n8n vouches that the execution still runs in the run's copy.
    const found = execution.parse(await api.request('GET', 'executions/' + engineId.parse(request.executionId)));
    if (found.id !== request.executionId || found.workflowId !== run.engineId || !['new', 'running'].includes(found.status))
      throw new StepError(409, 'The execution is not running in this copy');
    const publication = applied(run.workflowId);
    if (!publication || publication.engineId !== run.engineId || publication.version.revision !== run.revision)
      throw new StepError(409, 'The copy changed during the run');
    const { graph } = publication.version;
    const node = graph.nodes.find(item => item.id === request.nodeId);
    if (node?.type !== 'agent') throw new StepError(404, 'Unknown step');
    if (!store.claimStep(run.runId, node.id)) throw new StepError(409, 'The step already ran');
    let state: 'done' | 'failed' = 'failed';
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(stepMs)]);
      const result = await agents.thread({ runId: run.runId, executionId: request.executionId }, {
        role: node.parameters.role, step: node.name, model: node.parameters.model, prompt: node.parameters.prompt,
        input: 'Шаг «' + node.name + '» процесса «' + graph.name + '».',
      }, deadline);
      logger.log(result.outcome === 'done' ? 'info' : 'warn', 'team.run.step', 'Шаг прогона на машине агентов', { source: 'team-server',
        data: { run: run.runId, node: node.id, host: result.host, outcome: result.outcome } });
      if (result.outcome !== 'done' || !result.report) throw new StepError(502, 'The agent did not finish');
      state = 'done';
      return nodeResult.parse({ runId: run.runId, outcome: 'next', report: result.report });
    } finally {
      store.finishStep(run.runId, node.id, state);
    }
  }

  return { dispatch, step };
}
export type TeamRuns = ReturnType<typeof teamRuns>;
