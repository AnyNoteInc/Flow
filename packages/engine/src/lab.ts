import { EngineTimeout } from './loopback.js';
import { ephemeralProfile } from './profile.js';
import { z } from 'zod';
import { graphOperation, workflowDocument, type NodeRequest, type NodeResult, type WorkflowDocument } from '@flow/shared';
import { openBridge } from './bridge.js';
import type { N8nApi } from './api.js';
import { startSidecar, type Runtime, type Sidecar } from './sidecar.js';
import { edge } from './workflow.js';
import { randomUUID } from 'node:crypto';

export type PerformStep = (request: NodeRequest, transport?: AbortSignal) => Promise<NodeResult>;



function latch<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}
export async function withLab<T>(runtime: Runtime, root: string, signal: AbortSignal, action: (api: N8nApi) => Promise<T>,
  perform?: PerformStep, purpose: 'test' | 'editor' = 'test') {
  signal.throwIfAborted();
  if (!runtime.extensions) throw new Error('Unsafe lab');
  const temporary = await ephemeralProfile(root, purpose === 'test' ? 'lab-test' : 'lab-editor');
  const profile = temporary.path;
  let instance: Sidecar | undefined;
  let bridge: Awaited<ReturnType<typeof openBridge>> | undefined;
  let abort: (() => void) | undefined;
  try {
    if (perform) bridge = await openBridge(perform);
    signal.throwIfAborted();
    const ready = latch<N8nApi>();
    const stop = latch<never>();
    // The child has its own empty profile, single slot, in-memory credentials
    // and no production queue. It cannot start again after an error.
    let running = false;
    instance = startSidecar({
      runtime, profile, slots: 1, isolated: purpose, bridge: bridge?.credentials,
      vault: { get: async () => undefined, put: async () => {} },
      onReady: async api => { running = true; ready.resolve(api); },
      onStatus(status) {
        if (status.state === 'failed' || status.state === 'unavailable') stop.reject(new Error(running ? 'Lab terminated' : 'Lab startup failed'));
      },
    });
    abort = () => { stop.reject(new Error('Lab cancelled')); };
    signal.addEventListener('abort', abort, { once: true });
    const api = await Promise.race([ready.promise, stop.promise]);
    signal.throwIfAborted();
    return await Promise.race([action(api), stop.promise]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    try { await Promise.all([instance?.close(), bridge?.close()]); }
    finally { await temporary.close(); }
  }
}

// Project a strict domain graph into a fresh execution plan. No names, expressions,
// secrets, instructions, URLs or credential references become executable n8n input.
export function engineType(step: WorkflowDocument['nodes'][number]) {
  if (step.type === 'communicate' || step.type === 'awaitReply') throw new Error('Removed step');
  return step.type === 'browser' ? 'CUSTOM.flowBrowser' :
    graphOperation(step) === 'wait' ? 'CUSTOM.flowWait' : 'CUSTOM.flowStep';
}
export function graphNodes(value: WorkflowDocument, preview = false) {
  // A team approval becomes two n8n nodes: the wait for the team inbox and the step that
  // reads the decision. Only the approved branch continues; a rejection ends the execution.
  // A local test has no team inbox: there the approval is left out and the plan records it.
  return workflowDocument.parse(value).nodes.flatMap(step => step.type === 'approval' ? preview ? [] : [
    { id: step.id, type: 'CUSTOM.flowApproval', position: step.position, parameters: { operation: 'approval' } },
    { id: step.id + '-decision', type: 'CUSTOM.flowStep', position: [step.position[0] + 120, step.position[1]] as [number, number],
      parameters: { operation: 'decision' } },
  ] : [{
    id: step.id, type: engineType(step),
    position: step.position, parameters: { operation: preview && ['wait', 'browser'].includes(graphOperation(step)) ?
      'preview' : graphOperation(step) },
  }]).map((node, index) => ({ id: node.id, name: 'Step ' + (index + 1), type: node.type, typeVersion: 1,
    position: node.position, parameters: node.parameters }));
}
export function linearConnections(nodes: { name: string; type: string }[]) {
  return Object.fromEntries(nodes.slice(1).map((next, i) => {
    const source = nodes[i]!;
    const links = edge(next.name);
    if (source.type === 'CUSTOM.flowWait') links.main.push(...edge(next.name).main);
    return [source.name, links];
  }));
}
export function draftGraph(graph: WorkflowDocument) {
  const nodes = [
    { id: randomUUID(), name: 'Receive', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [-250, 0],
      webhookId: randomUUID(), parameters: { httpMethod: 'POST', path: randomUUID(), responseMode: 'onReceived' } },
    ...graphNodes(graph, true),
  ];
  return { name: 'Flow test', nodes, connections: linearConnections(nodes), settings: { executionOrder: 'v1' } };
}
const inactive = z.object({ id: z.string().regex(/^[\w-]{1,128}$/), active: z.literal(false) });
const outcome = z.object({ status: z.literal('success'), executionId: z.string().regex(/^[1-9]\d{0,18}$/) });

/** Five minutes for every agent, which may think for almost that long, and one for the rest. n8n waits an hour at most. */
export function draftSeconds(graph: WorkflowDocument) {
  return Math.min(3600, 60 + 300 * graph.nodes.filter(node => node.type === 'agent').length);
}
export async function executeDraft(api: Pick<N8nApi, 'request' | 'allowTestWorkflow' | 'testTool'>, graph: WorkflowDocument, runId: string, onCreate: (id: string) => void) {
  const { id } = inactive.parse(await api.request('POST', 'workflows', draftGraph(graph)));
  onCreate(id);
  await api.allowTestWorkflow(id);
  const seconds = draftSeconds(graph);
  const reply = await api.testTool('test_workflow', {
    workflowId: id, pinData: { Receive: [{ json: { runId } }] }, timeout: seconds,
  }, (seconds + 10) * 1000);
  const timeout = z.object({ status: z.literal('error'), executionId: z.string().regex(/^[1-9]\d{0,18}$/),
    error: z.string().regex(/^Workflow execution timed out after \d+ seconds$/) });
  if (timeout.safeParse(reply).success) throw new EngineTimeout();
  const test = outcome.parse(reply);
  const after = inactive.parse(await api.request('GET', 'workflows/' + id));
  if (after.id !== id) throw new Error('Unexpected workflow');
  return test.executionId;
}


const active = z.object({ id: z.string(), workflowId: z.string(), status: z.literal('running') });
export async function confirmLabStep(api: Pick<N8nApi, 'request'>, execution: string, workflow: string) {
  const row = active.parse(await api.request('GET', 'executions/' + execution));
  if (row.id !== execution || row.workflowId !== workflow) throw new Error('Unrelated workflow');
}
