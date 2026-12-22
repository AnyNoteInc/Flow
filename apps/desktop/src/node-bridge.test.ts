import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openBridge } from '@flow/engine';
import { FlowAgent, FlowWorktree } from '@flow/n8n-nodes-flow';
import type { NodeResult } from '@flow/shared';

// The shipped node talks to the shipped bridge over real loopback HTTP. Only the clocks are simulated.
const runId = randomUUID();
const minute = 60_000;
let received = 0;
type Context = ThisParameterType<FlowAgent['execute']>;
const context = (operation: string) => ({
  getNodeParameter: () => operation, getExecutionId: () => '12', getExecutionCancelSignal: () => undefined,
  getInputData: () => [{ json: { runId } }], getNode: () => ({ id: 'step' }),
}) as unknown as Context;
const settle = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  received = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // A deadline for the whole step must follow the simulated clock too, or these tests could not see one.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setInterval(() => controller.abort(), ms);
    return controller.signal;
  });
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const { body, status, headers } = await real(...args);
    return new Response(body!.pipeThrough(new TransformStream({ transform(part, next) { received++; next.enqueue(part); } })), { status, headers });
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([['checkout', FlowWorktree], ['develop', FlowAgent], ['review', FlowAgent]] as const)(
  'waits for a %s step that works for half an hour', async (operation, Node) => {
    let finish!: (value: NodeResult) => void;
    let left: AbortSignal | undefined;
    const bridge = await openBridge((_, transport) => { left = transport; return new Promise(resolve => { finish = resolve; }); });
    vi.stubGlobal('__flowBridge', bridge.credentials);
    try {
      const step = new Node().execute.call(context(operation));
      const failed = vi.fn();
      step.catch(failed);
      while (!left) await settle();
      for (let pulse = 1; pulse <= 30 * minute / 25_000; pulse++) {
        vi.advanceTimersByTime(25_000);
        while (received < pulse && !failed.mock.calls.length) await settle();
      }
      expect(failed).not.toHaveBeenCalled();
      expect(left.aborted).toBe(false);
      finish({ runId, outcome: 'next', report: 'Готово' });
      expect((await step)[0]).toEqual([{ json: { runId, outcome: 'next', report: 'Готово' } }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await bridge.close(); }
  });

it.each([['before any answer', false], ['in the middle of a step', true]])('gives up on a core that goes silent %s', async (_, started) => {
  const open: ServerResponse[] = [];
  const server = createServer((_, res) => { if (started) res.write(' '); open.push(res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  vi.stubGlobal('__flowBridge', { port: (server.address() as AddressInfo).port, token: 'b'.repeat(64) });
  try {
    const failed = vi.fn();
    const step = new FlowAgent().execute.call(context('develop')).catch(failed);
    while (!open.length || (started && !received)) await settle();
    await settle();
    vi.advanceTimersByTime(119_000);
    await settle();
    expect(failed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await step;
    expect(failed.mock.calls).toEqual([[new Error('Ядро не подтвердило шаг процесса.')]]);
  } finally { server.closeAllConnections(); server.close(); }
});
