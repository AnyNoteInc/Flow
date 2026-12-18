import { expect, it, vi } from 'vitest';
import { CodexSession, openThread, replayTransport, RpcClient, type Transport } from '../src/index.js';

function fixture() {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (raw: unknown) => void;
  const responses = new Map<string, { result?: object; error?: object }>();
  const send = vi.fn((raw: object) => {
    const request = raw as { method: string; id: number };
    const response = responses.get(request.method);
    if (response) receive({ id: request.id, ...response });
    else fake.send(raw);
  });
  const transport: Transport = {
    send, start(listener, closed) { receive = listener; fake.start(listener, closed); },
    close: () => fake.close(),
  };
  return { cwd, send, transport, responses };
}

it('forces workflow memory off before exposing any text, even with an enabled chat profile', async () => {
  const { cwd, transport, send } = fixture();
  const rpc = new RpcClient(transport, () => {}, () => {});
  await rpc.initialize();
  const { threadId } = await openThread(rpc, cwd, 'workflow', {
    enabled: true, disableOnExternalContext: false, minimumRemaining: 30,
  });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    method: 'thread/start', params: expect.objectContaining({ config: expect.objectContaining({
      'features.memories': false, 'memories.generate_memories': false,
      'memories.use_memories': false, 'memories.disable_on_external_context': true,
    }) }),
  }));
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    method: 'thread/memoryMode/set', params: { threadId, mode: 'disabled' },
  }));
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'turn/start' }));
  await rpc.close();
});

it('refuses to send text if the server cannot exclude memory', async () => {
  const { cwd, transport, send, responses } = fixture();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test' });
  await session.initialize();
  responses.set('thread/memoryMode/set', { error: { code: -32601 } });
  await expect(session.send('t', 'hi')).rejects.toMatchObject({ code: 'failed' });
  responses.delete('thread/memoryMode/set');
  responses.set('thread/memory/read', { result: { summary: 'unexpected' } });
  await expect(session.send('t', 'hi')).rejects.toMatchObject({ code: 'failed' });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'turn/start' }));
  await session.close();
});

it('invalidates the main chat when account/read detects a change during send', async () => {
  const { cwd, transport, send, responses } = fixture();
  const onAccount = vi.fn();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test', onAccount });
  await session.initialize();
  const account = { type: 'chatgpt' };
  responses.set('account/read', { result: { account, userId: 'first-private-id' } });
  await session.send('t', 'hi');
  responses.set('account/read', { result: { account, userId: 'next-private-id' } });
  await expect(session.send('t', 'hi')).rejects.toMatchObject({ code: 'interrupted' });
  expect(onAccount).toHaveBeenCalledWith(expect.objectContaining({ reset: true, method: 'chatgpt' }));
  expect(JSON.stringify(onAccount.mock.calls)).not.toContain('private-id');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
  responses.set('account/read', { result: { account: null } });
  await expect(session.send('t', 'hi')).rejects.toMatchObject({ code: 'unauthorized' });
  expect(onAccount).toHaveBeenLastCalledWith({ reset: true, pending: false, method: null });
  await session.close();
});

it('stops the session if an old thread cannot be released after a successful reset', async () => {
  const { cwd, transport, responses } = fixture();
  const onExit = vi.fn();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test', onExit });
  await session.initialize();
  await session.send('t', 'hi');
  responses.set('thread/unsubscribe', { error: { code: -1 } });
  await session.resetMemory();
  expect(onExit).toHaveBeenCalledOnce();
  await expect(session.send('t', 'hi')).rejects.toMatchObject({ code: 'offline' });
});
