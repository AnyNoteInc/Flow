import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { CodexSession, replayTransport } from '../src/index.js';

async function controlledTurn(cancelTimeout?: number, code = 'interrupted') {
  const cwd = process.cwd();
  const replay = replayTransport(cwd, 'test', { turns: [{ input: 'again', answer: 'ready' }] });
  let receive!: (value: unknown) => void;
  let disconnect!: () => void;
  let request: { id: number; params: { threadId: string } } | undefined;
  let interruptId: number | undefined;
  const send = vi.fn((raw: object) => {
    const value = raw as { method: string; id: number; params: { threadId: string } };
    if (value.method === 'turn/start' && !request) request = value;
    else if (value.method === 'turn/interrupt') interruptId = value.id;
    else replay.send(raw);
  });
  const client = new CodexSession({
    start(listener, closed) { disconnect = closed; receive = listener; replay.start(listener, closed); },
    send, close: () => replay.close(),
  }, { cwd, home: cwd, version: 'test', cancelTimeout });
  await client.initialize();
  const onStarted = vi.fn();
  const pending = client.send('local', 'first', undefined, onStarted);
  const rejected = expect(pending).rejects.toMatchObject({ code });
  await tick();
  const threadId = request!.params.threadId;
  const start = () => receive({ id: request!.id, result: { turn: { id: 'first', status: 'inProgress' } } });
  const item = () => receive({ method: 'item/completed', params: {
    threadId, turnId: 'first', item: { type: 'agentMessage', phase: 'final_answer', text: 'stale answer' },
  } });
  const complete = (status = 'completed') => receive({ method: 'turn/completed', params: {
    threadId, turn: { id: 'first', status },
  } });
  const acknowledge = () => receive({ id: interruptId, result: {} });
  const refuse = (id = interruptId) => receive({ id, error: { code: -1 } });
  return { client, rejected, start, item, complete, acknowledge, send, onStarted, disconnect, refuse, failStart: () => refuse(request!.id) };
}

it.each([false, true])('cancellation wins over a late completed event even with a buffered answer (%s)', async buffered => {
  const turn = await controlledTurn();
  turn.start();
  await tick();
  if (buffered) turn.item();
  const cancelling = turn.client.cancel('local');
  await tick();
  if (!buffered) turn.item();
  turn.complete();
  turn.acknowledge();
  await Promise.all([turn.rejected, cancelling]);
  await expect(turn.client.send('local', 'again')).resolves.toBe('ready');
  await turn.client.close();
});

it('waits for an in-flight turn/start and retirement, sharing one interrupt across simultaneous cancellations', async () => {
  const turn = await controlledTurn();
  let stopped = false;
  const cancelling = Promise.all([turn.client.cancel('local'), turn.client.cancel('local')])
    .then(() => { stopped = true; });
  await tick();
  expect(stopped).toBe(false);
  turn.start();
  await tick();
  expect(turn.send.mock.calls.filter(([request]) => 'method' in request && request.method === 'turn/interrupt')).toHaveLength(1);
  turn.acknowledge();
  await tick();
  expect(stopped).toBe(false);
  turn.complete();
  await Promise.all([turn.rejected, cancelling]);
  await expect(turn.client.send('local', 'again')).resolves.toBe('ready');
  expect(await turn.client.cancel('local')).toBe(false);
  await turn.client.close();
});

it('handles early completion buffered before the turn/start reply', async () => {
  const turn = await controlledTurn();
  const cancelling = turn.client.cancel('local');
  turn.item();
  turn.complete();
  turn.start();
  await Promise.all([turn.rejected, cancelling]);
  await turn.client.close();
});


it.each(['failed', 'timeout'])('retires the thread when interruption is unconfirmed (%s)', async code => {
  const turn = await controlledTurn(60, 'cancelUnconfirmed');
  turn.start();
  await tick();
  const cancellation = turn.client.cancel('local');
  await tick();
  if (code === 'failed') turn.refuse();
  else turn.acknowledge();
  await expect(cancellation).rejects.toMatchObject({ code });
  await turn.rejected;
  const retry = turn.client.send('local', 'again');
  turn.complete();
  await expect(retry).resolves.toBe('ready');
  expect(turn.send.mock.calls.filter(([request]) => 'method' in request && request.method === 'thread/start')).toHaveLength(2);
  await turn.client.close();
});

it.each([true, false])('announces a resumed turn only after a successful start (%s)', async success => {
  const turn = await controlledTurn(undefined, success ? 'interrupted' : 'failed');
  expect(turn.onStarted).not.toHaveBeenCalled();
  if (success) {
    turn.start();
    await tick();
    const cancelled = turn.client.cancel('local');
    turn.complete();
    await cancelled;
  } else turn.failStart();
  await turn.rejected;
  expect(turn.onStarted).toHaveBeenCalledTimes(success ? 1 : 0);
  await turn.client.close();
});


it('refuses to acknowledge a cancellation retired by the start RPC timeout instead of a terminal event', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const turn = await controlledTurn(undefined, 'timeout');
    await vi.advanceTimersByTimeAsync(25_000);
    const cancelling = expect(turn.client.cancel('local')).rejects.toMatchObject({ code: 'offline' });
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([turn.rejected, cancelling]);
    const retry = turn.client.send('local', 'again');
    await vi.advanceTimersByTimeAsync(500);
    await expect(retry).resolves.toBe('ready');
    expect(turn.send.mock.calls.filter(([request]) => 'method' in request && request.method === 'thread/start')).toHaveLength(2);
    await turn.client.close();
  } finally { vi.useRealTimers(); }
});

it('does not signal a successful handover when the transport dies before terminal notification', async () => {
  const turn = await controlledTurn(undefined, 'offline');
  turn.start();
  await tick();
  const cancelling = turn.client.cancel('local');
  await tick();
  turn.disconnect();
  await expect(cancelling).rejects.toMatchObject({ code: 'offline' });
  await turn.rejected;
  await expect(turn.client.send('local', 'again')).rejects.toMatchObject({ code: 'offline' });
  await turn.client.close();
});

it('ignores an in-progress turn mislabeled as a completion while interrupt is pending', async () => {
  const turn = await controlledTurn();
  turn.start();
  await tick();
  let done = false;
  const cancellation = turn.client.cancel('local').then(() => { done = true; });
  await tick();
  turn.complete('inProgress');
  turn.acknowledge();
  await tick();
  expect(done).toBe(false);
  turn.complete('interrupted');
  await Promise.all([turn.rejected, cancellation]);
  await turn.client.close();
});
