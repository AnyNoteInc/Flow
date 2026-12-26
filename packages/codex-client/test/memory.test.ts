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
  return { cwd, send, transport, responses, notify: (raw: unknown) => receive(raw) };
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

it('turns memory on for a process thread only when its profile asks, learning from external text too', async () => {
  for (const memory of [true, false, undefined]) {
    const { cwd, transport, send } = fixture();
    const rpc = new RpcClient(transport, () => {}, () => {});
    await rpc.initialize();
    const { threadId } = await openThread(rpc, cwd, 'workflow', undefined, { model: 'replay', developerInstructions: 'Test', memory });
    const on = memory === true;
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      method: 'thread/start', params: expect.objectContaining({ config: expect.objectContaining({
        'features.memories': on, 'memories.generate_memories': on, 'memories.use_memories': on,
        'memories.disable_on_external_context': !on,
      }) }),
    }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      method: 'thread/memoryMode/set', params: { threadId, mode: on ? 'enabled' : 'disabled' },
    }));
    await rpc.close();
  }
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

it('keeps the owner of the notes when the same user switches to a managed account, and marks the plan', async () => {
  const { cwd, transport, responses } = fixture();
  const onAccount = vi.fn();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test', onAccount });
  await session.initialize();
  const userId = 'same-user';
  responses.set('account/read', { result: { account: { type: 'chatgpt', planType: 'plus' }, userId } });
  const personal = await session.account();
  expect(personal.owner).toMatch(/^[0-9a-f]{64}$/);
  responses.set('account/read', { result: { account: { type: 'chatgpt', planType: 'enterprise' }, userId } });
  const { identity, ...managed } = await session.account();
  expect(personal).not.toHaveProperty('managed');
  expect(managed).toEqual({ method: 'chatgpt', pending: false, reset: true, owner: personal.owner, managed: true });
  // The process profile compares accounts by identity: a workspace is never the personal plan.
  expect(identity).toMatch(/^[0-9a-f]{64}$/);
  expect(identity).not.toBe(personal.identity);
  expect(onAccount).toHaveBeenCalledOnce();
  // Without a user id nobody can own anything, whatever the plan is.
  responses.set('account/read', { result: { account: { type: 'chatgpt', planType: 'enterprise' } } });
  expect(await session.account()).not.toHaveProperty('owner');
  await session.close();
});

it('detaches a previous thread after transient account loss and applies the new thread settings', async () => {
  const { cwd, transport, responses, send } = fixture();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test' });
  await session.initialize();
  await session.send('t', 'hi', { enabled: true, disableOnExternalContext: true, minimumRemaining: 30 });
  responses.set('account/read', { error: { code: -1 } });
  await expect(session.account()).rejects.toMatchObject({ code: 'failed' });
  responses.delete('account/read');
  await session.send('t', 'hi', { enabled: false, disableOnExternalContext: true, minimumRemaining: 30 });
  const opens = send.mock.calls.filter(([raw]) => 'method' in raw && raw.method === 'thread/start');
  expect(opens).toHaveLength(2);
  expect(opens[1]?.[0]).toMatchObject({ params: { config: { 'memories.use_memories': false } } });
  await session.close();
});

it('constrains workflow roles and verifies memory before sending any replay input', async () => {
  const { cwd, transport, send } = fixture();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test' });
  try {
    await session.initialize();
    const role = { model: 'replay-reviewer', developerInstructions: 'Review this sample without tools' };
    const { threadId, answer } = await session.workflow('local', cwd, 'hi', { ...role, effort: 'high' });
    expect(answer).toBe('ok');
    const messages = send.mock.calls.map(([value]) => value as { method: string });
    expect(messages).toContainEqual(expect.objectContaining({ method: 'thread/start',
      params: expect.objectContaining({ ...role, cwd, sandbox: 'read-only', approvalPolicy: 'never',
        config: expect.objectContaining({ model_reasoning_effort: 'high', 'features.memories': false }) }) }));
    expect(messages).toContainEqual(expect.objectContaining({ method: 'thread/memoryMode/set',
      params: { threadId, mode: 'disabled' } }));
    const sequence = messages.map(message => message.method);
    expect(sequence.indexOf('thread/memory/read')).toBeGreaterThan(sequence.indexOf('thread/memoryMode/set'));
    expect(sequence.indexOf('turn/start')).toBeGreaterThan(sequence.indexOf('thread/memory/read'));
    await session.release('local');
  } finally { await session.close(); }
});

it('blocks turn/start immediately on account/updated while the new account read is still pending', async () => {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'prior draft', answer: 'unexpected' }] });
  let receive!: (message: unknown) => void;
  let resume!: () => void;
  let readAccount: (() => void) | undefined;
  const calls: string[] = [];
  let changing = false;
  const session = new CodexSession({
    start(listener, closed) { receive = listener; fake.start(listener, closed); },
    send(request) {
      const { method } = request as { method: string };
      calls.push(method);
      if (method === 'thread/start') resume = () => fake.send(request);
      else if (method === 'account/read' && changing) readAccount = () => fake.send(request);
      else fake.send(request);
    },
    close: () => fake.close(),
  }, { cwd, home: cwd, version: 'test' });
  await session.initialize();
  const pending = session.send('main', 'prior draft');
  await vi.waitFor(() => expect(calls).toContain('thread/start'));
  changing = true;
  receive({ method: 'account/updated', params: {} });
  await vi.waitFor(() => expect(readAccount).toBeDefined());
  resume();
  await expect(pending).rejects.toMatchObject({ code: 'unauthorized' });
  expect(calls).not.toContain('turn/start');
  expect(calls).toContain('thread/unsubscribe');
  readAccount!();
  await session.close();
});

it('retires an anonymous workspace thread on account updates when continuity cannot be verified', async () => {
  const { cwd, transport, send, notify } = fixture();
  const onAccount = vi.fn();
  const session = new CodexSession(transport, { cwd, home: cwd, version: 'test', onAccount });
  await session.initialize();
  await session.send('main', 'hi');
  await session.account();
  expect(onAccount).not.toHaveBeenCalled();
  notify({ method: 'account/updated', params: {} });
  await vi.waitFor(() => expect(onAccount).toHaveBeenCalledWith({ method: 'chatgpt', pending: false, reset: true }));
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: 'thread/unsubscribe' }));
  await session.close();
});

it('replays an agreement only after closing a personal thread and honours owner, reset and budget', async () => {
  const cwd = process.cwd();
  const transport = replayTransport(cwd, 'test', { turns: [
    { input: 'remember', answer: 'ok', memory: { action: 'remember', remaining: 50 } },
    { input: 'check', answer: 'unset', memory: { action: 'recall', answer: 'saved' } },
    { input: 'external', answer: 'ok', memory: { action: 'external', source: 'web' } },
    { input: 'tool', answer: 'ok', calls: [{ name: 'workflow_list', arguments: {} }] },
  ] }, async () => {}, { index: 0 });
  const session = new CodexSession(transport, { cwd, version: 'test', home: cwd });
  await session.initialize();
  const ask = (input: string, minimumRemaining = 50, enabled = true) =>
    session.send('main', input, { minimumRemaining, enabled, disableOnExternalContext: true });
  const next = () => session.release('main');
  try {
    for (const source of ['external', 'tool']) {
      await ask('remember');
      await ask(source);
      await next();
      expect(await ask('check')).toBe('unset');
      await next();
    }
    await ask('remember', 51);
    await next();
    expect(await ask('check')).toBe('unset');
    await next();
    await ask('remember');
    await session.setMemory('main', false);
    await next();
    expect(await ask('check')).toBe('unset');
    await ask('remember');
    expect(await ask('check')).toBe('unset');
    await next();
    expect(await ask('check', 50, false)).toBe('unset');
    await next();
    expect(await ask('check')).toBe('saved');
    await next();
    expect((await session.workflow('auto', cwd, 'check', { model: 'test', developerInstructions: 'Test' })).answer).toBe('unset');
    await expect(session.setMemory('auto', true)).rejects.toMatchObject({ code: 'unauthorized' });
    await session.logout();
    await session.login();
    await session.account();
    expect(await ask('check')).toBe('unset');
    await session.logout();
    await session.login();
    await session.account();
    expect(await ask('check')).toBe('saved');
    await ask('remember');
    await session.resetMemory();
    expect(await ask('check')).toBe('unset');
    await next();
    await ask('external', 50, false);
    await session.setMemory('main', true);
    await ask('remember');
    await next();
    expect(await ask('check', 50, false)).toBe('unset');
    await session.setMemory('main', true);
    await ask('remember');
    await next();
    expect(await ask('check')).toBe('saved');
  } finally { await session.close(); }
});

// S6-15: without the permission profile a thread that works on code could read the whole disk.
it('keeps the memory of the ordinary chat beside its tools, and gives none to another chat with tools', async () => {
  const cwd = process.cwd();
  const session = new CodexSession(replayTransport(cwd, 'test', { turns: [
    { input: 'remember', answer: 'ok', memory: { action: 'remember', remaining: 50 } },
    { input: 'check', answer: 'unset', memory: { action: 'recall', answer: 'saved' } },
  ] }, async () => {}, { index: 0 }), { cwd, version: 'test', home: cwd });
  await session.initialize();
  const bind = vi.fn(async () => {});
  const ask = async (input: string, personal: boolean) => {
    const answer = await session.send('main', input, { minimumRemaining: 0, enabled: true, disableOnExternalContext: true }, undefined, bind, { remembers: personal });
    await session.release('main');
    return answer;
  };
  try {
    await ask('remember', false);
    expect(await ask('check', true)).toBe('unset');
    await ask('remember', true);
    expect(await ask('check', false)).toBe('unset');
    expect(await ask('check', true)).toBe('saved');
    expect(bind).toHaveBeenCalledTimes(5);
  } finally { await session.close(); }
});

it('opens a thread with code only under the permission profile it asked for', async () => {
  const { cwd, transport } = fixture();
  let applied = true;
  const rpc = new RpcClient({
    start(receive, closed) {
      transport.start(message => {
        const { result } = message as { result?: { activePermissionProfile?: unknown } };
        if (!applied && result?.activePermissionProfile) result.activePermissionProfile = null;
        receive(message);
      }, closed);
    },
    send: message => transport.send(message), close: () => transport.close(),
  }, () => {}, () => {});
  const open = () => openThread(rpc, cwd, 'workflow', undefined, { developerInstructions: 'Test', access: 'write',
    files: { profile: 'flow-code', rules: { ':root': 'read', ':workspace_roots': { '.': 'write' } } } });
  try {
    await rpc.initialize();
    await expect(open()).resolves.toHaveProperty('threadId');
    applied = false;
    await expect(open()).rejects.toMatchObject({ code: 'failed' });
  } finally { await rpc.close(); }
});
