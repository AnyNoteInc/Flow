import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HostMessage } from '@flow/shared';
import type { AgentCommand } from './agent-memory';
import { createTerminals, terminalProfile, testTerminalProfile } from './terminals';

const copy = '7d1f0c2a-3b4c-4d5e-8f60-718293a4b5c6';
const other = '8e2a1d3b-4c5d-4e6f-9a71-8293a4b5c6d7';
let chat: { threadId: string; generation: number; session?: string };
let sent: AgentCommand[];
let events: [string, unknown][];
let home: string;
let tree: string;
let user: string | undefined;
let commands: { setup: string | null; build: string | null; test: string | null };
const registration = '/flow/workspace/repos/pay-api/.git/worktrees/run';
beforeEach(() => {
  chat = { threadId: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', generation: 3, session: 'c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f' };
  sent = [];
  events = [];
  user = 'person';
  commands = { setup: null, build: 'make build', test: null };
  home = mkdtempSync(join(tmpdir(), 'flow-terminals-'));
  tree = join(home, 'workspace', 'worktrees', 'run');
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, '.git'), 'gitdir: ' + registration + '\n');
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function setup(reply: (command: AgentCommand) => HostMessage = () => ({ type: 'ok', id: 'x' })) {
  const copies = vi.fn(async (identity: { threadId: string; generation: number }) => {
    if (identity.threadId !== chat.threadId || identity.generation !== chat.generation) throw new Error('Чат недоступен.');
    const session = { ...chat };
    return { found: [{ id: copy, title: 'PAY-241 · Refund', copy: { path: tree, dir: registration } }],
      current: () => session.threadId === chat.threadId && session.generation === chat.generation };
  });
  const terminals = createTerminals({
    invoke: async command => { sent.push(command); return reply(command); },
    copies, chat: () => chat, publish: (channel, data) => { events.push([channel, data]); },
    user: generation => generation === undefined || generation === chat.generation ? user : undefined,
    branch: async ({ branch }) => branch === copy ? { title: 'fix/refund', copy: { path: tree, dir: registration }, commands } : undefined,
    profile: run => ({ command: run ? ['/bin/zsh', '-lic', run] : ['/bin/zsh', '-l'], env: { HOME: '/Users/person' } }),
  });
  return { terminals, copies, handlers: terminals.handlers as Record<string, (input: never) => unknown> };
}
const size = { cols: 100, rows: 30 };
const call = <T>(handlers: Record<string, (input: never) => unknown>, name: string, input: unknown) =>
  Promise.resolve().then(() => handlers[name]!(input as never)) as Promise<T>;

it('opens a terminal only in a working copy of the open session, with the shell and folder chosen by the core', async () => {
  const { handlers } = setup();
  const info = await call<{ id: string; copy: string; title: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  expect(info).toMatchObject({ copy, title: 'PAY-241 · Refund' });
  expect(sent[0]).toEqual({ method: 'terminalOpen', terminal: info.id, start: { cwd: tree, size, command: ['/bin/zsh', '-l'], env: { HOME: '/Users/person' } } });
  await expect(call(handlers, 'terminal.open', { ...chat, copy: other, size })).rejects.toThrow('Рабочая папка недоступна.');
  await expect(call(handlers, 'terminal.open', { ...chat, generation: 2, copy, size })).rejects.toThrow('Чат недоступен.');
  expect(sent).toHaveLength(1);
  expect(await call(handlers, 'terminal.list', chat)).toEqual([info]);
});

it('passes typing on, keeps what was printed in memory and closes the terminals of a session that left', async () => {
  const { terminals, handlers } = setup();
  const { id } = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  await call(handlers, 'terminal.input', { id, data: 'ls\r' });
  expect(sent.at(-1)).toEqual({ method: 'terminalWrite', terminal: id, data: Buffer.from('ls\r').toString('base64') });
  await call(handlers, 'terminal.resize', { id, size: { cols: 80, rows: 20 } });
  expect(sent.at(-1)).toEqual({ method: 'terminalResize', terminal: id, size: { cols: 80, rows: 20 } });
  // A letter split between two chunks of the PTY comes out whole.
  const bytes = Buffer.from('файл\n');
  terminals.receive({ type: 'terminalOutput', terminal: id, data: bytes.subarray(0, 3).toString('base64') });
  terminals.receive({ type: 'terminalOutput', terminal: id, data: bytes.subarray(3).toString('base64') });
  expect(events.filter(([channel]) => channel === 'terminal.output').map(([, data]) => data)).toEqual([
    { id, data: 'ф', end: 1 }, { id, data: 'айл\n', end: 5 }]);
  expect(await call(handlers, 'terminal.attach', { ...chat, id })).toEqual({ data: 'файл\n', end: 5 });
  await expect(call(handlers, 'terminal.attach', { ...chat, generation: 4, id })).rejects.toThrow('Терминал недоступен.');
  // Another saved session in the same chat: the terminal ends and is gone.
  chat = { ...chat, session: 'd3e4f5a6-b7c8-4d9e-8f1a-2b3c4d5e6f70' };
  expect(await call(handlers, 'terminal.list', chat)).toEqual([]);
  terminals.sync();
  expect(sent.at(-1)).toEqual({ method: 'terminalClose', terminal: id });
  await expect(call(handlers, 'terminal.input', { id, data: 'x' })).rejects.toThrow('Терминал недоступен.');
  expect(await call(handlers, 'terminal.list', chat)).toEqual([]);
});

it('keeps the last half megabyte, reports the end of a shell and of the Codex host', async () => {
  const { terminals, handlers } = setup();
  const first = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  const second = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  const line = 'x'.repeat(100_000);
  for (let i = 0; i < 8; i++) terminals.receive({ type: 'terminalOutput', terminal: first.id, data: Buffer.from(line).toString('base64') });
  const screen = await call<{ data: string; end: number }>(handlers, 'terminal.attach', { ...chat, id: first.id });
  expect(screen.end).toBe(800_000);
  expect(screen.data.length).toBeLessThanOrEqual(512 * 1024);
  expect(screen.data.length).toBeGreaterThan(400_000);
  terminals.receive({ type: 'terminalExit', terminal: first.id, code: 2 });
  expect(events.at(-1)).toEqual(['terminal.exit', { id: first.id, code: 2 }]);
  await expect(call(handlers, 'terminal.input', { id: first.id, data: 'x' })).rejects.toThrow('Терминал закрыт.');
  terminals.lost();
  expect(events.at(-1)).toEqual(['terminal.exit', { id: second.id, code: null }]);
  expect(await call(handlers, 'terminal.list', chat)).toEqual([
    { id: first.id, copy, title: 'PAY-241 · Refund', ended: { code: 2 } }, { id: second.id, copy, title: 'PAY-241 · Refund', ended: { code: null } }]);
  // A closed terminal is not closed again in the host.
  const count = sent.length;
  await call(handlers, 'terminal.close', { id: first.id });
  expect(sent).toHaveLength(count);
});

it('refuses a fifth terminal and forgets one the host could not start', async () => {
  const { handlers } = setup(command => command.method === 'terminalOpen' && sent.filter(item => item.method === 'terminalOpen').length === 5 ? { type: 'fault', id: 'x', code: 'failed' } : { type: 'ok', id: 'x' });
  for (let i = 0; i < 4; i++) await call(handlers, 'terminal.open', { ...chat, copy, size });
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Открыто слишком много терминалов.');
  const [one] = await call<{ id: string }[]>(handlers, 'terminal.list', chat);
  await call(handlers, 'terminal.close', { id: one!.id });
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Терминал недоступен.');
  expect(await call<unknown[]>(handlers, 'terminal.list', chat)).toHaveLength(3);
});

it('starts the person\'s login shell with their home and none of Flow\'s variables', () => {
  // Both macOS and Linux have and list /bin/sh; the machine that runs the checks may lack zsh.
  const { command, env } = terminalProfile({
    PATH: '/opt/homebrew/bin:/usr/bin', SHELL: '/bin/sh', LANG: 'ru_RU.UTF-8', SSH_AUTH_SOCK: '/tmp/agent', FLOW_HOME: '/x', FLOW_GATEWAY_TOKEN: 'a'.repeat(64),
    CODEX_HOME: '/c', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', HOME: '/wrong',
  }, { homedir: '/Users/person', shell: '/bin/sh', username: 'person', uid: 501, gid: 20 });
  expect(command).toEqual(['/bin/sh', '-l']);
  expect(env).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin', LANG: 'ru_RU.UTF-8', SSH_AUTH_SOCK: '/tmp/agent', HOME: '/Users/person', SHELL: '/bin/sh',
    TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Flow' });
  // A shell the system does not list is not started.
  expect(terminalProfile({ SHELL: '/tmp/evil' }, { homedir: '/h', shell: '/tmp/evil', username: 'p', uid: 1, gid: 1 }).command[0]).toMatch(/^\/bin\/(zsh|sh)$/);
  // A saved command goes to the same shell as one word, with what the person's interactive shell sets up.
  expect(terminalProfile({}, { homedir: '/h', shell: '/bin/sh', username: 'p', uid: 1, gid: 1 }, 'make test | tail -3').command).toEqual(['/bin/sh', '-lic', 'make test | tail -3']);
  expect(testTerminalProfile(home, 'make test').command).toEqual(['/bin/sh', '-c', 'make test']);
});

it('gives a test shell no profile of the person and a home inside the test FLOW_HOME', () => {
  const { command, env } = testTerminalProfile(home);
  expect(command).toEqual(['/bin/sh', '-i']);
  expect(env.HOME).toBe(join(home, 'state', 'terminal-test'));
  expect(statSync(env.HOME!).mode & 0o777).toBe(0o700);
});

it('refuses a working copy whose .git the agent pointed elsewhere, since a prompt would run git there', async () => {
  const { handlers } = setup();
  writeFileSync(join(tree, '.git'), 'gitdir: /tmp/agent-made\n');
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Рабочая папка недоступна.');
  rmSync(join(tree, '.git'));
  mkdirSync(join(tree, '.git'));
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Рабочая папка недоступна.');
  expect(sent).toEqual([]);
});

it('makes room among ended terminals, never among live ones, and lists four at most', async () => {
  const { terminals, handlers } = setup();
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push((await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size })).id);
  terminals.receive({ type: 'terminalExit', terminal: ids[1]!, code: 0 });
  const fifth = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  const listed = await call<{ id: string }[]>(handlers, 'terminal.list', chat);
  expect(listed.map(item => item.id)).toEqual([ids[0], ids[2], ids[3], fifth.id]);
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Открыто слишком много терминалов.');
});

it('sends long typing in pieces that fit the host and keeps letters whole', async () => {
  const { handlers } = setup();
  const { id } = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  const text = 'ж'.repeat(16_383) + '😀' + 'я'.repeat(30_000);
  await call(handlers, 'terminal.input', { id, data: text });
  const writes = sent.filter(command => command.method === 'terminalWrite') as { data: string }[];
  expect(writes.length).toBe(3);
  expect(writes.every(write => write.data.length <= 131_072)).toBe(true);
  expect(writes.map(write => Buffer.from(write.data, 'base64').toString('utf8')).join('')).toBe(text);
});

it('opens nothing when the saved session changes while the copies are looked up', async () => {
  const { handlers, copies } = setup();
  const lookup = copies.getMockImplementation()!;
  // The switch keeps thread and generation, so the copies' own check still passes.
  copies.mockImplementationOnce(async identity => {
    const found = await lookup(identity);
    chat = { ...chat, session: 'd3e4f5a6-b7c8-4d9e-8f1a-2b3c4d5e6f70' };
    return found;
  });
  await expect(call(handlers, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Чат недоступен.');
  expect(sent).toEqual([]);
  expect(await call(handlers, 'terminal.list', chat)).toEqual([]);
  // The same during the host's start: the shell it started is closed again.
  const { handlers: next } = setup(command => {
    if (command.method === 'terminalOpen') chat = { ...chat, session: 'e4f5a6b7-c8d9-4e0f-9a1b-2c3d4e5f6071' };
    return { type: 'ok', id: 'x' };
  });
  await expect(call(next, 'terminal.open', { ...chat, copy, size })).rejects.toThrow('Чат недоступен.');
  expect(sent.map(command => command.method)).toEqual(['terminalOpen', 'terminalClose']);
  expect(await call(next, 'terminal.list', chat)).toEqual([]);
});

const node = { folder: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', node: 'a'.repeat(32) };
type Opened = { ok: boolean; reason?: string; terminal?: { id: string } };
it('keeps a terminal of a branch through another chat, and closes it with the branch or the sign-in (S8-12)', async () => {
  const { terminals, handlers } = setup();
  const ask = (more: object = {}) => call<Opened>(handlers, 'repos.openTerminal', { generation: chat.generation, ...node, branch: copy, size, ...more });
  const { terminal } = await ask();
  const id = terminal!.id;
  expect(terminal).toEqual({ id, copy, title: 'fix/refund' });
  expect(sent[0]).toEqual({ method: 'terminalOpen', terminal: id, start: { cwd: tree, size, command: ['/bin/zsh', '-l'], env: { HOME: '/Users/person' } } });
  terminals.receive({ type: 'terminalOutput', terminal: id, data: Buffer.from('готово\n').toString('base64') });
  // Another chat takes over: the terminal is listed under its generation and works on.
  chat = { ...chat, threadId: 'c1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e', generation: 4 };
  terminals.sync();
  await expect(call(handlers, 'repos.terminals', { generation: 3 })).rejects.toThrow('Терминал недоступен.');
  expect(await call(handlers, 'repos.terminals', { generation: 4 })).toEqual([terminal]);
  expect(await call(handlers, 'repos.attachTerminal', { generation: 4, id })).toEqual({ data: 'готово\n', end: 7 });
  await call(handlers, 'terminal.input', { id, data: 'ls\r' });
  expect(sent.at(-1)!.method).toBe('terminalWrite');
  // The two kinds do not mix: the panel of a chat does not list or attach it, and a session's one is not a branch's.
  expect(await call(handlers, 'terminal.list', chat)).toEqual([]);
  await expect(call(handlers, 'terminal.attach', { ...chat, id })).rejects.toThrow('Терминал недоступен.');
  const session = await call<{ id: string }>(handlers, 'terminal.open', { ...chat, copy, size });
  await expect(call(handlers, 'repos.attachTerminal', { generation: 4, id: session.id })).rejects.toThrow('Терминал недоступен.');
  // Four of each.
  for (let index = 0; index < 3; index++) expect((await ask()).ok).toBe(true);
  expect(await ask()).toEqual({ ok: false, reason: 'limit' });
  expect((await call<{ id: string }[]>(handlers, 'repos.terminals', { generation: 4 }))).toHaveLength(4);

  // The branch goes: every shell in its copy ends first, the chat's too.
  sent = [];
  await terminals.leave(copy);
  expect(sent.map(command => command.method)).toEqual(Array(5).fill('terminalClose'));
  expect(await call(handlers, 'repos.terminals', { generation: 4 })).toEqual([]);
  // Without a connection the person is not known, and nothing closes; somebody else's sign-in closes it.
  const last = (await ask()).terminal!.id;
  user = undefined;
  terminals.sync();
  await expect(call(handlers, 'terminal.input', { id: last, data: 'x' })).rejects.toThrow('Терминал недоступен.');
  user = 'person';
  terminals.signedIn('person');
  expect(await call(handlers, 'repos.terminals', { generation: 4 })).toHaveLength(1);
  user = 'other';
  expect(await call(handlers, 'repos.terminals', { generation: 4 })).toEqual([]);
  terminals.signedIn('other');
  expect(sent.at(-1)).toEqual({ method: 'terminalClose', terminal: last });
});

it('runs only a saved command, reads it from the core and says why a terminal did not open', async () => {
  const { terminals, handlers } = setup(command => command.method === 'terminalOpen' && command.start.command.includes('make fail') ? { type: 'fault', id: 'x', code: 'failed' } : { type: 'ok', id: 'x' });
  const ask = (more: object = {}) => call<Opened>(handlers, 'repos.openTerminal', { generation: 3, ...node, branch: copy, size, ...more });
  const built = await ask({ run: 'build' });
  expect(built).toMatchObject({ ok: true, terminal: { run: 'build', title: 'fix/refund' } });
  expect(sent[0]).toMatchObject({ start: { command: ['/bin/zsh', '-lic', 'make build'] } });
  terminals.receive({ type: 'terminalExit', terminal: built.terminal!.id, code: 2 });
  expect(await call(handlers, 'repos.terminals', { generation: 3 })).toEqual([{ id: built.terminal!.id, copy, title: 'fix/refund', run: 'build', ended: { code: 2 } }]);
  expect(await ask({ run: 'test' })).toEqual({ ok: false, reason: 'command' });
  expect(await ask({ branch: other })).toEqual({ ok: false, reason: 'missing' });
  commands = { ...commands, test: 'make fail' };
  expect(await ask({ run: 'test' })).toEqual({ ok: false, reason: 'failed' });
  writeFileSync(join(tree, '.git'), 'gitdir: /tmp/agent-made\n');
  expect(await ask()).toEqual({ ok: false, reason: 'changed' });
  await expect(ask({ generation: 2 })).rejects.toThrow('Терминал недоступен.');
  expect(await call(handlers, 'repos.terminals', { generation: 3 })).toHaveLength(1);
});
