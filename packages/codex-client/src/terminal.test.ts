import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Transport } from './rpc.js';
import { createTerminals, hangUp, hangUpLeft, replayTerminalTransport, shellOf } from './terminal.js';

let folder: string;
beforeEach(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), 'flow-terminal-'))); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

const terminal = '0b0c5d1e-6f70-4a8b-9c0d-1e2f3a4b5c6d';
const second = '1c1d6e2f-7081-4b9c-8d1e-2f3a4b5c6d7e';
function collector() {
  const text = new Map<string, string>();
  const exits = new Map<string, number | null>();
  return {
    text, exits,
    events: {
      output: (id: string, base64: string) => text.set(id, (text.get(id) ?? '') + Buffer.from(base64, 'base64').toString()),
      exit: (id: string, code: number | null) => exits.set(id, code),
    },
  };
}
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const b64 = (text: string) => Buffer.from(text).toString('base64');

it('asks app-server for a PTY with the user rights, its own environment and no timeout or output cap', async () => {
  const sent: { id?: number; method: string; params?: Record<string, unknown> }[] = [];
  let receive: (message: unknown) => void = () => {};
  let closed = 0;
  const fake: Transport = {
    start(listener) { receive = listener; },
    send(message) {
      const request = message as { id?: number; method: string; params?: Record<string, unknown> };
      sent.push(request);
      if (request.method === 'initialize') receive({ id: request.id, result: { userAgent: 'flow/0', codexHome: '/h' } });
      if (request.method === 'command/exec/write' || request.method === 'command/exec/resize') receive({ id: request.id, result: {} });
    },
    async close() { closed++; },
  };
  const seen = collector();
  const terminals = createTerminals(() => fake, seen.events);
  await terminals.open(terminal, { cwd: folder, command: ['/bin/zsh', '-l'], env: { HOME: '/Users/person', TERM: 'xterm-256color' }, size: { cols: 100, rows: 30 } });
  const exec = sent.find(message => message.method === 'command/exec')!;
  expect(exec.params).toMatchObject({ command: ['/bin/zsh', '-l'], cwd: folder, processId: terminal, tty: true, size: { cols: 100, rows: 30 },
    sandboxPolicy: { type: 'dangerFullAccess' }, disableTimeout: true, disableOutputCap: true });
  expect(exec.params!.env).toMatchObject({ HOME: '/Users/person', TERM: 'xterm-256color', CODEX_HOME: null, FLOW_GATEWAY_TOKEN: null, TMPDIR: null });
  receive({ method: 'command/exec/outputDelta', params: { processId: terminal, stream: 'stdout', capReached: false, deltaBase64: b64('привет') } });
  // Output of a process the host did not start is dropped.
  receive({ method: 'command/exec/outputDelta', params: { processId: second, stream: 'stdout', capReached: false, deltaBase64: b64('чужое') } });
  expect(seen.text.get(terminal)).toBe('привет');
  expect(seen.text.has(second)).toBe(false);
  await terminals.write(terminal, b64('ls\r'));
  await terminals.resize(terminal, { cols: 80, rows: 24 });
  await expect(terminals.write(second, b64('x'))).rejects.toThrow('unauthorized');
  receive({ id: exec.id, result: { exitCode: 0, stdout: '', stderr: '' } });
  await until(() => seen.exits.has(terminal));
  expect(seen.exits.get(terminal)).toBe(0);
  // The last terminal took its app-server with it.
  await until(() => closed === 1);
});

it('runs a shell in the folder, takes Enter as a new line and ends the commands of a closed terminal', async () => {
  const seen = collector();
  const terminals = createTerminals(() => replayTerminalTransport(), seen.events);
  await terminals.open(terminal, { cwd: folder, command: ['/bin/sh'], env: { HOME: folder, MARK: 'flow-test' }, size: { cols: 80, rows: 24 } });
  await terminals.write(terminal, b64('pwd; echo "$MARK:$CODEX_HOME:"\r'));
  await until(() => (seen.text.get(terminal) ?? '').includes('flow-test::'));
  expect(seen.text.get(terminal)).toContain(folder);
  await terminals.write(terminal, b64('sleep 4711 & echo "job:$!:"\r'));
  await until(() => /job:\d+:/.test(seen.text.get(terminal) ?? ''));
  // By its own number: a search by name finds the same test running next to this one.
  const job = Number(/job:(\d+):/.exec(seen.text.get(terminal)!)![1]);
  expect(process.kill(job, 0)).toBe(true);
  await terminals.shutdown();
  await until(() => { try { process.kill(job, 0); return false; } catch { return true; } });
  expect(seen.exits.get(terminal)).toBeNull();
  await expect(terminals.open(second, { cwd: folder, command: ['/bin/sh'], env: {}, size: { cols: 80, rows: 24 } })).rejects.toThrow('offline');
});

it('reports the exit code of a shell that ended and refuses a terminal over the limit', async () => {
  const seen = collector();
  const terminals = createTerminals(() => replayTerminalTransport(), seen.events, 1);
  await terminals.open(terminal, { cwd: folder, command: ['/bin/sh'], env: {}, size: { cols: 80, rows: 24 } });
  await expect(terminals.open(second, { cwd: folder, command: ['/bin/sh'], env: {}, size: { cols: 80, rows: 24 } })).rejects.toThrow('busy');
  await terminals.write(terminal, b64('exit 3\r'));
  await until(() => seen.exits.has(terminal));
  expect(seen.exits.get(terminal)).toBe(3);
  await terminals.shutdown();
});

it('hangs up every process group on the terminal of the shell, and nothing else', async () => {
  const listing = [
    '  100     1   100 ??       ', // the app-server
    '  200   100   200 ttys004  ', // its shell
    '  201   200   201 ttys004  ', // a command in the foreground
    '  202     1   202 ttys004  ', // a background job its shell left behind
    '  300   100   300 ??       ', // a helper without a terminal
    '  400   399   400 ttys005  ', // another terminal
    '  500     1     1 ttys004  ', // never the group of launchd
  ].join('\n');
  const started = [
    '  100    90   100 ttys001  ', // an app-server started from a developer's terminal
    '  110   100   110 ttys001  ', // a helper of it on that terminal
    '  111   100   100 ttys001  ', // another one in the server's group
    '  120    80   120 ttys001  ', // the developer's own shell
    '  200   100   200 ttys004  ', // the terminal's shell
    '  202     1   202 ttys004  ',
  ].join('\n');
  const hung: number[] = [];
  await hangUp(100, async () => listing, group => { hung.push(group); });
  expect(hung.sort()).toEqual([200, 201, 202]);
  hung.length = 0;
  await hangUp(100, async () => started, group => { hung.push(group); });
  expect(hung.sort()).toEqual([200, 202]);
  hung.length = 0;
  await hangUp(undefined, async () => listing, group => { hung.push(group); });
  expect(hung).toEqual([]);
});

it('hangs up the groups a shell left on its terminal when its app-server is gone, and none of another terminal there', async () => {
  const before = [
    '  100     1   100 ??       ', // the app-server
    '  200   100   200 ttys004  ', // its shell
    '  202   200   202 ttys004  ', // a background job
  ].join('\n');
  const after = [
    '  200     1   200 ttys004  ', // the shell, left to launchd
    '  202   200   202 ttys004  ',
    '  203   202   202 ttys004  ', // a child of the job
    '  210     1   210 ttys004  ', // a job its shell no longer holds
    '  300   299   300 ttys004  ', // a login of another terminal that took the same PTY
    '  301   300   301 ttys004  ',
    '  400     1   400 ttys005  ', // another terminal
  ].join('\n');
  const hung: number[] = [];
  const shell = await shellOf(100, async () => before);
  expect(shell).toEqual({ pid: 200, tty: 'ttys004' });
  await hangUpLeft(shell, async () => after, group => { hung.push(group); });
  expect(hung.sort()).toEqual([200, 202, 210]);
  hung.length = 0;
  await hangUpLeft(undefined, async () => after, group => { hung.push(group); });
  expect(hung).toEqual([]);

  // A terminal whose app-server's connection closed: what its shell printed first told where the shell was.
  let receive: (message: unknown) => void = () => {};
  let disconnected: () => void = () => {};
  let listing = before;
  const fake: Transport = {
    pid: 100,
    start(listener, closed) { receive = listener; disconnected = closed; },
    send(message) {
      const request = message as { id?: number; method: string };
      if (request.method === 'initialize') receive({ id: request.id, result: { userAgent: 'flow/0', codexHome: '/h' } });
    },
    async close() {},
  };
  const seen = collector();
  const terminals = createTerminals(() => fake, seen.events, 4, { list: async () => listing, signal: group => { hung.push(group); } });
  await terminals.open(terminal, { cwd: folder, command: ['/bin/sh'], env: {}, size: { cols: 80, rows: 24 } });
  receive({ method: 'command/exec/outputDelta', params: { processId: terminal, stream: 'stdout', capReached: false, deltaBase64: b64('$ ') } });
  await new Promise(resolve => setTimeout(resolve, 10));
  listing = after;
  disconnected();
  await until(() => hung.length === 3);
  expect(hung.sort()).toEqual([200, 202, 210]);
  expect(seen.exits.get(terminal)).toBeNull();
});
