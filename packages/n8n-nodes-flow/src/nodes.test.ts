import { randomUUID } from 'node:crypto';
import type { IExecuteFunctions, IWebhookFunctions } from 'n8n-workflow';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FlowAgent } from './FlowAgent.node.js';
import { FlowApproval } from './FlowApproval.node.js';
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
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toEqual({ kind: operation, runId, nodeId: 'real', executionId: '12' });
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
