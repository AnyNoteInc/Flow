import { expect, it, vi } from 'vitest';
import { CodexSession, recordTranscript, replayTransport, RpcClient, type Transport } from '../src/index.js';

function harness() {
  const send = vi.fn<(message: object) => void>();
  const notify = vi.fn();
  const exit = vi.fn();
  let receive!: (message: unknown) => void;
  let crash!: () => void;
  const transport: Transport = {
    send, start(listener, close) { receive = listener; crash = close; }, async close() {},
  };
  const rpc = new RpcClient(transport, notify, exit);
  return { send, receive, crash, rpc, notify, exit };
}

it('correlates out-of-order replies and keeps private account fields out of results', async () => {
  const { rpc, receive, send } = harness();
  const first = rpc.call('account/read', { refreshToken: false });
  const second = rpc.call('account/logout', {});
  expect(send.mock.calls[0]?.[0]).toMatchObject({ id: 1, method: 'account/read' });
  receive({ id: 2, result: {} });
  receive({ id: 1, result: { account: { type: 'chatgpt', email: 'private@example.org' } } });
  expect(await first).toEqual({ account: { type: 'chatgpt' } });
  expect(await second).toEqual({});
  await rpc.close();
});

it('rejects unsolicited approvals, ignores irrelevant notifications and discards raw errors', async () => {
  const { rpc, receive, send, notify } = harness();
  const pending = rpc.call('account/read', { refreshToken: false });
  receive({ id: 'server-1', method: 'item/commandExecution/requestApproval', params: { command: 'not a command' } });
  expect(send).toHaveBeenLastCalledWith({ id: 'server-1', error: { code: -32601, message: 'Request not enabled' } });
  receive({ method: 'untrusted/event', params: { secret: true } });
  receive({ method: 'item/completed', params: { item: { type: 'commandExecution' } } });
  expect(notify).not.toHaveBeenCalled();
  receive({ id: 1, error: { code: -1, message: 'sensitive error' } });
  await expect(pending).rejects.toMatchObject({ message: 'failed' });
  await rpc.close();
});

it('times out requests and rejects every pending operation when the transport fails', async () => {
  const { rpc, crash, exit } = harness();
  await expect(rpc.call('account/read', { refreshToken: false }, 5)).rejects.toMatchObject({ code: 'timeout' });
  const pending = rpc.call('account/read', { refreshToken: false });
  crash();
  crash();
  await expect(pending).rejects.toMatchObject({ code: 'offline' });
  await expect(rpc.call('account/logout', {})).rejects.toMatchObject({ code: 'offline' });
  expect(exit).toHaveBeenCalledOnce();
});

it('records sanitized exchanges, replays known turns only and handles cancellation', async () => {
  const cwd = process.cwd();
  const turns = recordTranscript([{ input: 'test', answer: 'OK sensitive' }], value => value.replace('sensitive', '***'));
  expect(JSON.stringify(turns)).not.toContain('sensitive');
  const session = new CodexSession(replayTransport(cwd, 'test', turns), { cwd, version: 'test', home: cwd });
  await session.initialize();
  expect(await session.send('t', 'test')).toBe('OK ***');
  await expect(session.send('t', 'unknown')).rejects.toMatchObject({ code: 'failed' });
  const reply = session.send('t', 'test');
  const interrupted = expect(reply).rejects.toMatchObject({ code: 'interrupted' });
  await expect(session.send('t', 'duplicate')).rejects.toMatchObject({ code: 'busy' });
  await new Promise(resolve => setImmediate(resolve));
  await session.cancel('t');
  await interrupted;
  await session.close();
});

it('rejects an unpinned app-server or a different CODEX_HOME', async () => {
  const cwd = process.cwd();
  const fixture = { turns: [{ input: 'test', answer: 'ok' }] };
  for (const [home, version] of [[cwd, 'wrong'], ['/', 'test']] as const) {
    const session = new CodexSession(replayTransport(home, version, fixture), { cwd, version: 'test', home: cwd });
    await expect(session.initialize()).rejects.toMatchObject({ code: 'offline' });
  }
});

function deferredStart() {
  const cwd = process.cwd();
  const fake = replayTransport(cwd, 'test', { turns: [{ input: 'hi', answer: 'ok' }] });
  let receive!: (message: unknown) => void;
  let requestId: number | undefined;
  const send = vi.fn((raw: object) => {
    const request = raw as { method: string; id: number };
    if (request.method === 'thread/start') requestId = request.id;
    else fake.send(raw);
  });
  const client = new CodexSession({
    start(listener, closed) { receive = listener; fake.start(listener, closed); },
    send, close: () => fake.close(),
  }, { cwd, home: cwd, version: 'test', smoke: true });
  function opened(overrides = {}) {
    receive({ id: requestId, result: {
      cwd, thread: { id: 'test' }, model: 'test', approvalPolicy: 'never',
      sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [], ...overrides,
    } });
  }
  return { client, send, opened };
}

it('cancels while a thread is being created, before sending any text', async () => {
  const { client, send, opened } = deferredStart();
  await client.initialize();
  const reply = client.send('main', 'hi');
  await new Promise(resolve => setImmediate(resolve));
  await client.cancel('main');
  opened();
  await expect(reply).rejects.toMatchObject({ code: 'interrupted' });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'turn/start' }));
  await client.close();
});

it.each([
  { cwd: '/' },
  { sandbox: { type: 'readOnly', networkAccess: true } },
  { sandbox: { type: 'workspaceWrite' } },
  { approvalPolicy: 'on-request' },
  { instructionSources: ['/example/AGENTS.md'] },
])('does not start a smoke test outside the requested isolation: %j', async override => {
  const { client, send, opened } = deferredStart();
  await client.initialize();
  const reply = client.send('main', 'hi');
  await new Promise(resolve => setImmediate(resolve));
  opened(override);
  await expect(reply).rejects.toMatchObject({ code: 'failed' });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'turn/start' }));
  await client.close();
});

it('reports credential storage failures without forwarding the app-server error or OAuth parameters', async () => {
  const { receive, notify } = harness();
  receive({ method: 'account/login/completed', params: {
    loginId: 'l1', success: false, error: 'Could not save to keychain: sensitive details',
  } });
  expect(notify).toHaveBeenCalledWith({ method: 'account/login/completed',
    params: { loginId: 'l1', success: false, error: 'credentials' } });
});

it('cancels a pending browser login without ever logging out a completed session during cleanup', async () => {
  const cwd = process.cwd();
  const replay = replayTransport(cwd, 'test', { turns: [{ input: 'ping', answer: 'ok' }] });
  let receive!: (reply: object) => void;
  const calls: string[] = [];
  const session = new CodexSession({
    start(listener, closed) { receive = listener; replay.start(listener, closed); },
    send(request) {
      const { id, method } = request as { id: number; method: string };
      calls.push(method);
      if (method === 'account/login/start') {
        receive({ id, result: { type: 'chatgpt', authUrl: 'https://example.invalid/sign-in', loginId: 'pending' } });
      } else if (method === 'account/login/cancel') receive({ id, result: {} });
      else replay.send(request);
    },
    close: () => replay.close(),
  }, { cwd, home: cwd, version: 'test' });
  await session.initialize();
  await session.login();
  await session.logout(true);
  expect(calls).toContain('account/login/cancel');
  await session.login();
  expect((await session.account()).method).toBe('chatgpt');
  await session.logout(true);
  expect(calls.filter(call => call === 'account/login/cancel')).toHaveLength(1);
  expect(calls).not.toContain('account/logout');
  await session.close();
});

it('omits parameters on the pinned config reload request', async () => {
  const { rpc, send, receive } = harness();
  const pending = rpc.call('config/mcpServer/reload', {});
  expect(send).toHaveBeenCalledWith({ id: 1, method: 'config/mcpServer/reload' });
  receive({ id: 1, result: {} });
  await pending;
});
