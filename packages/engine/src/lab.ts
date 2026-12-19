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
export function graphNodes(value: WorkflowDocument, preview = false) {
  return workflowDocument.parse(value).nodes.map((step, index) => ({
    id: step.id, name: 'Step ' + (index + 1), type: step.type==='communicate' ? 'CUSTOM.flowMessage' : graphOperation(step) === 'wait' ? 'CUSTOM.flowWait' : 'CUSTOM.flowStep', typeVersion: 1,
    position: step.position, parameters: { operation: preview && (graphOperation(step) === 'wait' || step.type === 'communicate') ? 'preview' : graphOperation(step) },
  }));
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

export async function executeDraft(api: Pick<N8nApi, 'request' | 'allowTestWorkflow' | 'testTool'>, graph: WorkflowDocument, runId: string, onCreate: (id: string) => void) {
  const { id } = inactive.parse(await api.request('POST', 'workflows', draftGraph(graph)));
  onCreate(id);
  await api.allowTestWorkflow(id);
  const reply = await api.testTool('test_workflow', {
    workflowId: id, pinData: { Receive: [{ json: { runId } }] }, timeout: 25,
  });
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
