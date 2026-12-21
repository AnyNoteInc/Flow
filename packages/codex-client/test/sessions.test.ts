import { expect, it, vi } from 'vitest';
import { CodexSession, replayTransport, type Transport } from '../src/index.js';

async function open() {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (raw: unknown) => void;
  const errors = new Map<string, string>();
  const results = new Map<string, object>();
  const send = vi.fn((raw: object) => {
    const { method, id } = raw as { method: string; id: number };
    const message = errors.get(method);
    if (message) queueMicrotask(() => receive({ id, error: { code: -32600, message } }));
    else if (results.has(method)) queueMicrotask(() => receive({ id, result: results.get(method) }));
    else fake.send(raw);
  });
  const transport: Transport = {
    send, start(listener, closed) { receive = listener; fake.start(listener, closed); }, close: () => fake.close(),
  };
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test' });
  await session.initialize();
  const sent = (method: string) => send.mock.calls.map(([raw]) => raw as { method: string; params: Record<string, unknown> }).filter(raw => raw.method === method);
  return { session, sent, errors, results };
}
const memory = { enabled: true, disableOnExternalContext: true, minimumRemaining: 30 };

it('resumes a chat thread under the limits of a new one and with its memory choice', async () => {
  const { session, sent } = await open();
  const opened = vi.fn();
  expect(await session.send('main', 'hi', { ...memory, enabled: false }, undefined, undefined, { resume: 'earlier', history: '[]', opened })).toBe('ok');
  expect(opened).toHaveBeenCalledWith('earlier');
  expect(sent('thread/start')).toEqual([]);
  expect(sent('thread/resume')[0]!.params).toMatchObject({ threadId: 'earlier', excludeTurns: true, sandbox: 'read-only', approvalPolicy: 'never',
    config: { 'features.shell_tool': false, 'features.computer_use': false, 'features.memories': false, web_search: 'disabled' } });
  expect(sent('thread/memoryMode/set')[0]!.params).toEqual({ threadId: 'earlier', mode: 'disabled' });
  // The second message stays in the open thread.
  await session.send('main', 'hi', undefined, undefined, undefined, { resume: 'earlier', opened });
  expect(sent('thread/resume')).toHaveLength(1);
  expect(opened).toHaveBeenCalledTimes(1);
  await session.close();
});

it('opens a new thread only when Codex no longer has the earlier one', async () => {
  const { session, sent, errors } = await open();
  errors.set('thread/resume', 'config is invalid');
  await expect(session.send('main', 'hi', memory, undefined, undefined, { resume: 'earlier' })).rejects.toMatchObject({ code: 'failed' });
  expect(sent('thread/start')).toEqual([]);
  errors.set('thread/resume', 'no rollout found for thread id earlier');
  const opened = vi.fn();
  expect(await session.send('main', 'hi', memory, undefined, undefined, { resume: 'earlier', opened })).toBe('ok');
  expect(opened.mock.calls[0]![0]).not.toBe('earlier');
  await session.close();
});

it('leaves a thread that remembers more than the session allows, and refuses a wider one', async () => {
  const { session, sent, results } = await open();
  const off = { ...memory, enabled: false };
  const reply = (change: object) => ({ thread: { id: 'earlier' }, model: 'gpt', cwd: process.cwd(), approvalPolicy: 'never',
    sandbox: { type: 'readOnly', networkAccess: false }, ...change });
  for (const change of [{ sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } }, { cwd: '/' }, { thread: { id: 'other' } }]) {
    results.set('thread/resume', reply(change));
    await expect(session.send('main', 'hi', off, undefined, undefined, { resume: 'earlier' })).rejects.toMatchObject({ code: 'failed' });
  }
  expect(sent('turn/start')).toEqual([]);
  expect(sent('thread/start')).toEqual([]);
  results.set('thread/resume', reply({}));
  results.set('thread/memory/read', { summary: 'Говорили о зарплатах' });
  // The replacement is checked in the same way, so nothing is sent while a summary cannot be excluded.
  await expect(session.send('main', 'hi', off, undefined, undefined, { resume: 'earlier' })).rejects.toMatchObject({ code: 'failed' });
  expect(sent('thread/start')).toHaveLength(1);
  expect(sent('turn/start')).toEqual([]);
  await session.close();
});

it('changes the memory mode of a thread that is not loaded', async () => {
  const { session, sent, errors } = await open();
  await session.setMemory('main', false, 'earlier');
  expect(sent('thread/memoryMode/set')[0]!.params).toEqual({ threadId: 'earlier', mode: 'disabled' });
  errors.set('thread/memoryMode/set', 'disk is full');
  await expect(session.setMemory('main', false, 'earlier')).rejects.toMatchObject({ code: 'failed' });
  await session.close();
});

it('counts a missing thread as deleted and any other refusal as a failure', async () => {
  const { session, sent, errors } = await open();
  await session.send('main', 'hi', memory, undefined, undefined, { resume: 'earlier' });
  await session.forget('earlier');
  expect(sent('thread/delete')[0]!.params).toEqual({ threadId: 'earlier' });
  // The deleted thread is not used again.
  await session.send('main', 'hi', memory);
  expect(sent('thread/start')).toHaveLength(1);
  errors.set('thread/delete', 'no rollout found for thread id gone');
  await session.forget('gone');
  errors.set('thread/delete', 'disk is full');
  await expect(session.forget('other')).rejects.toMatchObject({ code: 'failed' });
  await session.close();
});
