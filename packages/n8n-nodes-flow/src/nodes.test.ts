import { randomUUID } from 'node:crypto';
import type { IExecuteFunctions, IWebhookFunctions } from 'n8n-workflow';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FlowAgent } from './FlowAgent.node.js';
import { FlowApproval } from './FlowApproval.node.js';
import { FlowBrowser } from './FlowBrowser.node.js';
import { FlowMessage } from './FlowMessage.node.js';
import { FlowWait } from './FlowWait.node.js';
import { FlowStep } from './FlowStep.node.js';
import { FlowWorktree } from './FlowWorktree.node.js';
import { route } from './client.js';

const runId = randomUUID();
const resumeUrl = 'http://127.0.0.1:8200/webhook-waiting/12?signature=' + 'a'.repeat(64);
const bridge = { port: 8300, token: 'b'.repeat(64) };
const request = vi.fn<typeof fetch>();
function context(operation: string, rows: unknown[] = [{ json: { runId } }], url: unknown = resumeUrl) {
  return {
    getNodeParameter: () => operation, getExecutionId: () => '12', getExecutionCancelSignal: () => undefined,
    getInputData: () => rows, evaluateExpression: () => url, putExecutionToWait: vi.fn(),
  } as unknown as IExecuteFunctions;
}

beforeEach(() => {
  vi.stubGlobal('__flowBridge', bridge);
  request.mockReset().mockImplementation(async () => Response.json({ runId, outcome: 'next' }));
  vi.stubGlobal('fetch', request);
});
afterEach(() => { vi.unstubAllGlobals(); });

it.each(['checkout', 'cleanup'])('projects only the run, execution and allowed worktree operation (%s)', async operation => {
  const ctx = context(operation, [{ json: { body: { runId, cwd: '/other' }, untrusted: 'value' } }]);
  expect(await new FlowWorktree().execute.call(ctx)).toEqual([[{ json: { runId, outcome: 'next' } }]]);
  const [url, init] = request.mock.calls[0]!;
  expect(url).toBe('http://127.0.0.1:8300/v1/step');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit',
    headers: { 'content-type': 'application/json', 'x-flow-node': bridge.token } });
  expect(JSON.parse(String(init!.body))).toEqual({ runId, executionId: '12', kind: operation });
});

it('routes review, rejection and success to distinct outputs', async () => {
  request.mockResolvedValueOnce(Response.json({ runId, outcome: 'return' }));
  expect(await new FlowAgent().execute.call(context('review'))).toEqual([[], [{ json: { runId, outcome: 'return' } }]]);
  request.mockResolvedValueOnce(Response.json({ runId, outcome: 'rejected' }));
  expect(await new FlowStep().execute.call(context('decision'))).toEqual([[], [], [{ json: { runId, outcome: 'rejected' } }]]);
  expect(route({ runId, outcome: 'approved' }, 3)).toEqual([[{ json: { runId, outcome: 'approved' } }], [], []]);
  expect(() => route({ runId, outcome: 'return' })).toThrow();
});

it('rejects unsupported operations, bad inputs and untrusted resume links before contacting the bridge', async () => {
  await expect(new FlowAgent().execute.call(context('publish'))).rejects.toThrow();
  await expect(new FlowWorktree().execute.call(context('checkout', []))).rejects.toThrow();
  await expect(new FlowStep().execute.call(context('draft', [{ json: { runId } }, {}]))).rejects.toThrow();
  await expect(new FlowStep().execute.call(context('draft', [{ json: { runId: '../other' } }]))).rejects.toThrow();
  await expect(new FlowApproval().execute.call(context('publish'))).rejects.toThrow();
  await expect(new FlowApproval().execute.call(context('permission', undefined, 'https://invalid.test'))).rejects.toThrow();
  vi.stubGlobal('__flowBridge', undefined);
  await expect(new FlowAgent().execute.call(context('review'))).rejects.toThrow('Missing Flow bridge');
  expect(request).not.toHaveBeenCalled();
});

it('arms the wait only after the core acknowledges the approval, keeping the resume URL out of node output', async () => {
  const node = new FlowApproval();
  const approve = context('approval');
  const output = await node.execute.call(approve);
  expect(approve.putExecutionToWait).toHaveBeenCalledExactlyOnceWith(expect.any(Date), { acceptsResumeRequest: true });
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({ runId, executionId: '12', kind: 'approval', resumeUrl });
  expect(JSON.stringify(output)).not.toContain('signature');
  const skip = context('permission');
  request.mockResolvedValueOnce(Response.json({ runId, outcome: 'skipped' }));
  await node.execute.call(skip);
  expect(skip.putExecutionToWait).not.toHaveBeenCalled();
  const webhook = { getBodyData: () => ({ runId, text: 'ignored', decision: 'approve' }) } as unknown as IWebhookFunctions;
  await expect(node.webhook.call(webhook)).resolves.toEqual({ workflowData: [[{ json: { runId } }]], webhookResponse: { resumed: true } });
});

it('rejects an unsuccessful or unrelated acknowledgement without leaking reply data or entering a wait', async () => {
  for (const reply of [new Response('private response', { status: 403 }),
    Response.json({ runId: randomUUID(), outcome: 'next' }), Response.json({ runId, outcome: 'other' })]) {
    const ctx = context('approval');
    request.mockResolvedValueOnce(reply);
    await expect(new FlowApproval().execute.call(ctx)).rejects.toThrow(/^Ядро не подтвердило шаг процесса\.$/);
    expect(ctx.putExecutionToWait).not.toHaveBeenCalled();
  }
});


it.each(['collect', 'agent', 'compose'])('binds %s to the current node instead of the input payload', async operation => {
  const ctx = context(operation, [{ json: { runId, nodeId: 'fake' } }]);
  Object.assign(ctx, { getNode: () => ({ id: 'real' }) });
  await new FlowStep().execute.call(ctx);
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({ kind: operation, runId, nodeId: 'real', executionId: '12',
    ...(operation === 'agent' && { resumeUrl }) });
  expect(ctx.putExecutionToWait).not.toHaveBeenCalled();
});

it('parks an agent whose call on a server waits for the person and continues with the run alone', async () => {
  const node = new FlowStep();
  const ctx = Object.assign(context('agent'), { getNode: () => ({ id: 'analyst' }) });
  request.mockResolvedValueOnce(Response.json({ runId, outcome: 'waiting' }));
  const output = await node.execute.call(ctx);
  expect(ctx.putExecutionToWait).toHaveBeenCalledExactlyOnceWith(expect.any(Date), { acceptsResumeRequest: true });
  expect(JSON.stringify(output)).not.toContain('signature');
  const post = (value: unknown) => node.webhook.call({ getBodyData: () => value } as IWebhookFunctions);
  expect((await post({ runId, report: 'ignored' })).workflowData).toEqual([[{ json: { runId, outcome: 'next' } }], [], []]);
  await expect(post({ runId: 'other' })).rejects.toThrow();
});

it('separates a synthetic preview from an armed wait and validates both resume branches', async () => {
  const node = new FlowWait();
  const ctx = (mode: string) => Object.assign(context(mode), { getNode: () => ({ id: 'response' }) });
  const preview = ctx('preview');
  expect(await node.execute.call(preview)).toEqual([[{ json: { runId, response: 'reply' } }], []]);
  expect(preview.putExecutionToWait).not.toHaveBeenCalled();
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({
    runId, kind: 'wait', nodeId: 'response', executionId: '12', preview: true,
  });
  const live = ctx('wait');
  expect(await node.execute.call(live)).toEqual([[], []]);
  expect(live.putExecutionToWait).toHaveBeenCalledOnce();
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body))).toEqual({
    runId, kind: 'wait', nodeId: 'response', executionId: '12', resumeUrl,
  });
  const post = (value: unknown) => node.webhook.call({ getBodyData: () => value } as IWebhookFunctions);
  for (const response of ['reply', 'timeout']) {
    const json = { runId, response };
    const expected = response === 'reply' ? [[{ json }], []] : [[], [{ json }]];
    expect((await post(json)).workflowData).toEqual(expected);
  }
  for (const invalid of [{ runId }, { runId, response: 'approved' }, { runId, response: 'reply', url: 'other' }])
    await expect(post(invalid)).rejects.toThrow();
});

it('binds a communication step without accepting a recipient, author or message from n8n',async ()=>{
  const node = new FlowMessage();
  const ctx = (mode:string)=>Object.assign(context(mode,[{json:{runId,recipient:'other',message:'untrusted'}}]),
    {getNode:()=>({id:'outgoing'})});
  const preview=ctx('preview');
  await node.execute.call(preview);
  expect(preview.putExecutionToWait).not.toHaveBeenCalled();
  const live=ctx('communicate');
  expect(await node.execute.call(live)).toEqual([[]]);
  expect(live.putExecutionToWait).toHaveBeenCalledOnce();
  const expected={runId,nodeId:'outgoing',executionId:'12',kind:'communicate'};
  expect(request.mock.calls.map(([,init])=>JSON.parse(String(init!.body)))).toEqual([
    {...expected,preview:true},{...expected,resumeUrl},
  ]);
  const resume=(value:unknown)=>node.webhook.call({getBodyData:()=>value} as IWebhookFunctions);
  expect((await resume({runId})).workflowData).toEqual([[{json:{runId}}]]);
  await expect(resume({runId,recipient:'other'})).rejects.toThrow();
  await expect(node.execute.call(ctx('draft'))).rejects.toThrow();
});

it('on a team worker reaches the team core named by the environment with the token from its file', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = mkdtempSync(join(tmpdir(), 'flow-nodes-'));
  try {
    writeFileSync(join(folder, 'node-bridge'), 'c'.repeat(48) + '\n');
    vi.stubGlobal('__flowBridge', undefined);
    vi.stubEnv('FLOW_TEAM_BRIDGE', 'http://team-server:8789');
    vi.stubEnv('FLOW_TEAM_BRIDGE_TOKEN_FILE', join(folder, 'node-bridge'));
    const ctx = { ...context('agent'), getNode: () => ({ id: 'analyst' }) } as unknown as IExecuteFunctions;
    expect(await new FlowStep().execute.call(ctx)).toEqual([[{ json: { runId, outcome: 'next' } }], [], []]);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('http://team-server:8789/v1/step');
    expect(init).toMatchObject({ headers: { 'x-flow-node': 'c'.repeat(48) } });
    expect(JSON.parse(String(init!.body))).toEqual({ runId, executionId: '12', kind: 'agent', nodeId: 'analyst' });
    vi.stubEnv('FLOW_TEAM_BRIDGE', 'http://10.213.0.10:8789');
    expect(await new FlowStep().execute.call(ctx)).toEqual([[{ json: { runId, outcome: 'next' } }], [], []]);
    expect(request.mock.calls[1]![0]).toBe('http://10.213.0.10:8789/v1/step');
    vi.stubEnv('FLOW_TEAM_BRIDGE', 'http://team-server:8789/elsewhere');
    await expect(new FlowStep().execute.call(ctx)).rejects.toThrow('Missing Flow bridge');
    vi.stubEnv('FLOW_TEAM_BRIDGE', 'http://team-server:8789');
    writeFileSync(join(folder, 'node-bridge'), 'short');
    await expect(new FlowStep().execute.call(ctx)).rejects.toThrow('Missing Flow bridge');
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }
});

it('arms a browser step with its resume endpoint and wakes it only for a run', async () => {
  const node = new FlowBrowser();
  const ctx = (mode: string, url?: unknown) => Object.assign(context(mode, undefined, url), { getNode: () => ({ id: 'site' }) });
  const preview = ctx('preview');
  await node.execute.call(preview);
  expect(preview.putExecutionToWait).not.toHaveBeenCalled();
  const live = ctx('browser');
  await node.execute.call(live);
  expect(live.putExecutionToWait).toHaveBeenCalledOnce();
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))).toEqual([
    { runId, kind: 'browser', nodeId: 'site', executionId: '12', preview: true },
    { runId, kind: 'browser', nodeId: 'site', executionId: '12', resumeUrl },
  ]);
  await expect(node.execute.call(ctx('browser', 42))).rejects.toThrow();
  await expect(node.execute.call(ctx('approval'))).rejects.toThrow();
  const post = (value: unknown) => node.webhook.call({ getBodyData: () => value } as IWebhookFunctions);
  expect((await post({ runId })).workflowData).toEqual([[{ json: { runId } }]]);
  await expect(post({ runId: 'other' })).rejects.toThrow();
});
