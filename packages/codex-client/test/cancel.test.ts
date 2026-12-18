import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { CodexSession, replayTransport } from '../src/index.js';

async function controlledTurn() {
  const cwd = process.cwd();
  const replay = replayTransport(cwd, 'test', { turns: [{ input: 'again', answer: 'ready' }] });
  let receive!: (value: unknown) => void;
  let request: { id: number; params: { threadId: string } } | undefined;
  let interruptId: number | undefined;
  const send = vi.fn((raw: object) => {
    const value = raw as { method: string; id: number; params: { threadId: string } };
    if (value.method === 'turn/start' && !request) request = value;
    else if (value.method === 'turn/interrupt') interruptId = value.id;
    else replay.send(raw);
  });
  const client = new CodexSession({
    start(listener, closed) { receive = listener; replay.start(listener, closed); },
    send, close: () => replay.close(),
  }, { cwd, home: cwd, version: 'test' });
  await client.initialize();
  const pending = client.send('local', 'first');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'interrupted' });
  await tick();
  const threadId = request!.params.threadId;
  const start = () => receive({ id: request!.id, result: { turn: { id: 'first', status: 'inProgress' } } });
  const item = () => receive({ method: 'item/completed', params: {
    threadId, turnId: 'first', item: { type: 'agentMessage', phase: 'final_answer', text: 'stale answer' },
  } });
  const complete = () => receive({ method: 'turn/completed', params: {
    threadId, turn: { id: 'first', status: 'completed' },
  } });
  const acknowledge = () => receive({ id: interruptId, result: {} });
  return { client, rejected, start, item, complete, acknowledge, send };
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
