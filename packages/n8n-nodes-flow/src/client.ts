import type { IExecuteFunctions, INodeExecutionData, INodeTypeDescription } from 'n8n-workflow';
import { graphStep, nodeRequest, nodeResult, runId, type NodeRequest, type NodeResult } from '@flow/shared';

interface Bridge {
  port: number;
  token: string;
}

export function description(name: string, displayName: string, details: string,
  operations: [string, string][] = [], outputs = 1): INodeTypeDescription {
  return {
    displayName, name, group: ['transform'], version: 1, description: details,
    defaults: { name: displayName }, inputs: ['main'], outputs: Array.from({ length: outputs }, () => 'main' as const),
    properties: operations.length ? [{
      name: 'operation', displayName: 'Действие', type: 'options', default: operations[0]![0],
      options: operations.map(([value, name]) => ({ value, name })),
    }] : [],
  };
}

function inputId(context: IExecuteFunctions) {
  const rows = context.getInputData();
  const data = rows[0]?.json;
  if (rows.length !== 1 || !data) throw new Error('Missing run input');
  const body = data.body;
  const nested = body && typeof body === 'object' && 'runId' in body ? body.runId : undefined;
  return runId.parse(data.runId ?? nested);
}

export async function step(ctx: IExecuteFunctions, allowed: NodeRequest['kind'][], resumeUrl?: string, preview?: true) {
  const bridge = (globalThis as typeof globalThis & { __flowBridge?: Bridge }).__flowBridge;
  if (!bridge) throw new Error('Missing Flow bridge');
  const kind = allowed.length === 1 ? allowed[0] : ctx.getNodeParameter('operation', 0);
  if (!allowed.some(item => item === kind)) throw new Error('Invalid node operation');
  const nodeId = graphStep.safeParse(kind).success ? ctx.getNode().id : undefined;
  const response = kind === 'compose' ? ctx.getInputData()[0]?.json.response : undefined;
  const request = nodeRequest.parse({ nodeId, runId: inputId(ctx), kind, executionId: ctx.getExecutionId(), resumeUrl, preview, response });
  const signals = request.kind === 'verify' ? [] : [AbortSignal.timeout(120_000)];
  const cancel = ctx.getExecutionCancelSignal();
  if (cancel) signals.push(cancel);
  try {
    const response = await fetch('http://127.0.0.1:' + bridge.port + '/v1/step', {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.any(signals),
      headers: { 'x-flow-node': bridge.token, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(); }
    const result = nodeResult.parse(await response.json());
    if (result.runId !== request.runId) throw new Error();
    return result;
  } catch {
    throw new Error('Ядро не подтвердило шаг процесса.');
  }
}

export function route(result: NodeResult, outputs = 1): INodeExecutionData[][] {
  const index = result.outcome === 'return' ? 1 : result.outcome === 'rejected' ? 2 : 0;
  if (index >= outputs) throw new Error('Invalid step outcome');
  return Array.from({ length: outputs }, (_, i) => i === index ? [{ json: { ...result } }] : []);
}
