import { readFileSync } from 'node:fs';
import type { IExecuteFunctions, INodeExecutionData, INodeTypeDescription } from 'n8n-workflow';
import { afterWait, graphStep, nodeRequest, nodeResult, runId, stepSilenceMs, type NodeRequest, type NodeResult } from '@flow/shared';

interface Bridge {
  port: number;
  token: string;
}

// Solo: the sidecar launcher installs the loopback bridge as a frozen global. Team: the worker's
// environment names the team core on the internal network and a file with the node token.
// TODO(open-question-8): HTTPS to the team core on the real server.
const bridgeHere = () => (globalThis as typeof globalThis & { __flowBridge?: Bridge }).__flowBridge;
/** Not the team server: only here the core can resume a parked step of an agent. */
export const inApplication = () => !!bridgeHere();
function endpoint() {
  const local = bridgeHere();
  if (local) return { url: 'http://127.0.0.1:' + local.port + '/v1/step', token: local.token };
  const origin = process.env.FLOW_TEAM_BRIDGE;
  const file = process.env.FLOW_TEAM_BRIDGE_TOKEN_FILE;
  if (!origin || !file || !/^http:\/\/(?:[a-z][a-z0-9-]{0,62}|\d{1,3}(?:\.\d{1,3}){3}):[1-9]\d{1,4}$/.test(origin)) throw new Error('Missing Flow bridge');
  const token = readFileSync(file, 'utf8').trim();
  if (!/^[\x21-\x7e]{32,256}$/.test(token)) throw new Error('Missing Flow bridge');
  return { url: origin + '/v1/step', token };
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
  const bridge = endpoint();
  const kind = allowed.length === 1 ? allowed[0] : ctx.getNodeParameter('operation', 0);
  if (!allowed.some(item => item === kind)) throw new Error('Invalid node operation');
  const nodeId = graphStep.safeParse(kind).success ? ctx.getNode().id : undefined;
  const response = (afterWait as readonly unknown[]).includes(kind) ? ctx.getInputData()[0]?.json.response : undefined;
  const request = nodeRequest.parse({ nodeId, runId: inputId(ctx), kind, executionId: ctx.getExecutionId(), resumeUrl, preview, response });
  // Counted in ticks, not elapsed time: after the computer sleeps, one late tick is not silence.
  const silence = new AbortController();
  let quiet = 0;
  const watch = setInterval(() => { if (++quiet >= 12) silence.abort(); }, stepSilenceMs / 12);
  const signals = [silence.signal];
  const cancel = ctx.getExecutionCancelSignal();
  if (cancel) signals.push(cancel);
  try {
    const response = await fetch(bridge.url, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.any(signals),
      headers: { 'x-flow-node': bridge.token, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
    const decoder = new TextDecoder();
    let text = '';
    for await (const part of response.body) {
      quiet = 0;
      text += decoder.decode(part, { stream: true });
    }
    const result = nodeResult.parse(JSON.parse(text));
    if (result.runId !== request.runId) throw new Error();
    return result;
  } catch {
    throw new Error('Ядро не подтвердило шаг процесса.');
  } finally { clearInterval(watch); }
}

export function route(result: NodeResult, outputs = 1): INodeExecutionData[][] {
  const index = result.outcome === 'return' ? 1 : result.outcome === 'rejected' ? 2 : 0;
  if (index >= outputs) throw new Error('Invalid step outcome');
  return Array.from({ length: outputs }, (_, i) => i === index ? [{ json: { ...result } }] : []);
}
