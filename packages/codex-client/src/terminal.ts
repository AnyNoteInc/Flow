import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import type { TerminalSize } from '@flow/shared';
import { RpcClient, CodexError, type Transport } from './rpc.js';

export interface TerminalEvents {
  output(terminal: string, base64: string): void;
  exit(terminal: string, code: number | null): void;
}
export interface TerminalCommand { cwd: string; command: string[]; env: Record<string, string>; size: TerminalSize }

// Variables the app-server itself gets from Flow. With `inherit = "none"` they do not reach the shell; unset anyway.
const serverOnly = ['CODEX_HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'GIT_CONFIG_GLOBAL', 'TMP', 'TEMP', 'TMPDIR', 'NO_PROXY', 'no_proxy', 'FLOW_GATEWAY_TOKEN', 'FLOW_LEASE', 'FLOW_LEASE_THREAD',
  'FLOW_LEASE_SESSION', 'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS'];
export function terminalEnvironment(env: Record<string, string>): Record<string, string | null> {
  return { ...Object.fromEntries(serverOnly.map(key => [key, null])), ...env };
}

/**
 * What closing a terminal window does: every process group on the shell's terminal gets SIGHUP, so that commands started
 * in the background end with the shell. Codex itself would only stop the shell. `server` is the app-server whose child the
 * shell is; each terminal has an app-server of its own. The shell leads a session of its own on a PTY. The terminal the
 * app-server or Flow itself was started from (`pnpm dev`, a test run) is never hung up.
 */
const processes = () => new Promise<string>(resolve =>
  execFile('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,tty='], { timeout: 3000 }, (_error, stdout) => resolve(stdout ?? '')));
const hangSignal = (group: number) => { process.kill(-group, 'SIGHUP'); };
type Row = { pid: number; parent: number; group: number; tty: string };
const rowsOf = (listing: string): Row[] => listing.split('\n').map(line => line.trim().split(/\s+/)).filter(row => row.length === 4)
  .map(([pid, parent, group, tty]) => ({ pid: Number(pid), parent: Number(parent), group: Number(group), tty: tty! }));
/** The shells `server` started: leaders of their own group on a PTY that is not the terminal Flow itself runs on. */
function shells(rows: Row[], server: number) {
  const own = new Set(rows.filter(row => row.pid === server || row.pid === process.pid).map(row => row.tty));
  return rows.filter(row => row.parent === server && row.pid === row.group && /^(tty|pts)/.test(row.tty) && !own.has(row.tty));
}
function signalAll(groups: Set<number>, signal: (group: number) => void) {
  for (const group of groups) if (group > 1 && group !== process.pid) try { signal(group); } catch { /* Already gone. */ }
}
export async function hangUp(server: number | undefined, list = processes, signal: (group: number) => void = hangSignal) {
  if (!server || process.platform === 'win32') return;
  const rows = rowsOf(await list());
  const ttys = new Set(shells(rows, server).map(row => row.tty));
  signalAll(new Set(rows.filter(row => ttys.has(row.tty)).map(row => row.group)), signal);
}
/** The shell of a terminal while its app-server runs, to be found again once that app-server is gone. */
export async function shellOf(server: number | undefined, list = processes): Promise<{ pid: number; tty: string } | undefined> {
  if (!server || process.platform === 'win32') return undefined;
  const [shell] = shells(rowsOf(await list()), server);
  return shell && { pid: shell.pid, tty: shell.tty };
}
/**
 * The app-server of a terminal went away without closing it: its shell's groups get SIGHUP all the same. Only processes
 * on the shell's PTY that descend from the shell or were left to launchd by it: the PTY may already serve another terminal.
 */
export async function hangUpLeft(shell: { pid: number; tty: string } | undefined, list = processes, signal: (group: number) => void = hangSignal) {
  if (!shell || process.platform === 'win32') return;
  const rows = rowsOf(await list()).filter(row => row.tty === shell.tty);
  const parents = new Map(rows.map(row => [row.pid, row.parent]));
  const ours = (pid: number) => {
    for (let at: number | undefined = pid, steps = 0; at !== undefined && steps < 64; at = parents.get(at), steps++) {
      if (at === shell.pid) return true;
      const parent = parents.get(at);
      if (parent === 1) return true;
      if (parent === undefined) return false;
    }
    return false;
  };
  signalAll(new Set(rows.filter(row => ours(row.pid)).map(row => row.group)), signal);
}

/**
 * S7-06: the person's terminals, each a `command/exec` with a PTY in an app-server of its own. That app-server holds no
 * thread and no gateway token, and stops with its shell. Closing a terminal or the host ends the shell and its commands.
 */
export function createTerminals(transport: () => Transport, events: TerminalEvents, limit = 4,
  system: { list?: () => Promise<string>; signal?: (group: number) => void } = {}) {
  const running = new Map<string, { rpc: RpcClient; pid?: number; shell?: Promise<{ pid: number; tty: string } | undefined>; stopping?: true }>();
  let closed = false;
  /** The connection ended or the exec failed without a close of ours: the shell's jobs are hung up from what was recorded. */
  function lost(terminal: string, rpc: RpcClient) {
    const entry = running.get(terminal);
    if (entry?.rpc !== rpc) return;
    const shell = entry.stopping ? undefined : entry.shell;
    end(terminal, null);
    void shell?.then(found => hangUpLeft(found, system.list, system.signal)).catch(() => {});
  }
  function end(terminal: string, code: number | null) {
    const entry = running.get(terminal);
    if (!entry) return;
    running.delete(terminal);
    events.exit(terminal, code);
    void entry.rpc.close();
  }
  function rpcOf(terminal: string) {
    const entry = running.get(terminal);
    if (!entry) throw new CodexError('unauthorized');
    return entry.rpc;
  }
  async function stop(terminal: string) {
    const entry = running.get(terminal);
    if (!entry) return;
    entry.stopping = true;
    await hangUp(entry.pid, system.list, system.signal);
    await entry.rpc.call('command/exec/terminate', { processId: terminal }, 5000).catch(() => {});
    end(terminal, null);
  }
  return {
    async open(terminal: string, start: TerminalCommand) {
      if (closed) throw new CodexError('offline');
      if (running.has(terminal) || running.size >= limit) throw new CodexError('busy');
      const channel = transport();
      const rpc = new RpcClient(channel, message => {
        const entry = running.get(terminal);
        if (message.method !== 'command/exec/outputDelta' || message.params.processId !== terminal || !message.params.deltaBase64 ||
            entry?.rpc !== rpc) return;
        // The shell is running once it prints (its prompt): where it is is noted for the case its app-server goes.
        entry.shell ??= shellOf(entry.pid, system.list).catch(() => undefined);
        // A large chunk goes on in pieces, each within the host message limit.
        const bytes = Buffer.from(message.params.deltaBase64, 'base64');
        for (let start = 0; start < bytes.length; start += 196_608)
          events.output(terminal, bytes.subarray(start, start + 196_608).toString('base64'));
      }, () => lost(terminal, rpc));
      running.set(terminal, { rpc, pid: channel.pid });
      try { await rpc.initialize(); } catch (error) {
        if (running.get(terminal)?.rpc === rpc) running.delete(terminal);
        await rpc.close();
        throw error;
      }
      if (running.get(terminal)?.rpc !== rpc) {
        await rpc.close();
        throw new CodexError('interrupted');
      }
      // The answer comes when the shell ends; until then the shell lives as long as this connection.
      void rpc.call('command/exec', {
        command: start.command, cwd: start.cwd, processId: terminal, tty: true, size: start.size,
        sandboxPolicy: { type: 'dangerFullAccess' }, disableTimeout: true, disableOutputCap: true,
        env: terminalEnvironment(start.env),
      }, 2 ** 31 - 1).then(result => end(terminal, result.exitCode), () => lost(terminal, rpc));
    },
    async write(terminal: string, base64: string) {
      await rpcOf(terminal).call('command/exec/write', { processId: terminal, deltaBase64: base64 });
    },
    async resize(terminal: string, size: TerminalSize) {
      await rpcOf(terminal).call('command/exec/resize', { processId: terminal, size });
    },
    close: stop,
    async shutdown() {
      closed = true;
      await Promise.all([...running.keys()].map(stop));
    },
  };
}

// Like a PTY closing, the signal reaches the shell and every group its commands started, background jobs included.
async function kill(child: ChildProcess, signal: NodeJS.Signals) {
  const rows = (await processes()).split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 4);
  const tree = new Set([child.pid!]);
  const groups = new Set([child.pid!]);
  for (let found = true; found;) {
    found = false;
    for (const [pid, parent, group] of rows) if (tree.has(parent!) && !tree.has(pid!)) { tree.add(pid!); groups.add(group!); found = true; }
  }
  for (const group of groups) if (group > 1 && group !== process.pid) try { process.kill(-group, signal); } catch { /* Already gone. */ }
  try { child.kill(signal); } catch { /* Already gone. */ }
}
const replayRequest = z.object({ id: z.number().optional(), method: z.string(), params: z.record(z.string(), z.unknown()).default({}) });
/**
 * Codex in tests has no PTY of its own. This stand-in runs the shell on pipes and turns Enter into a new line, as a PTY
 * would. It never starts the real app-server, so a test sends nothing anywhere.
 */
export function replayTerminalTransport(): Transport {
  let receive: (message: unknown) => void = () => {};
  const children = new Map<string, ChildProcess>();
  const reply = (id: number | undefined, result: unknown) => { if (id !== undefined) receive({ id, result }); };
  return {
    start(listener) { receive = listener; },
    send(message) {
      const request = replayRequest.safeParse(message);
      if (!request.success) return;
      const { id, method, params } = request.data;
      if (method === 'initialize') return reply(id, { userAgent: 'flow/replay', codexHome: 'replay' });
      const processId = String(params.processId ?? '');
      if (method === 'command/exec') {
        const command = params.command as string[];
        const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: command[0] };
        for (const [key, value] of Object.entries(params.env as Record<string, string | null>)) {
          if (value === null) delete env[key];
          else env[key] = value;
        }
        const child = spawn(command[0]!, command.slice(1), { cwd: params.cwd as string, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
        children.set(processId, child);
        // A PTY ends each printed line with a carriage return too (onlcr).
        const forward = (chunk: Buffer) => receive({ method: 'command/exec/outputDelta', params: { processId, stream: 'stdout',
          capReached: false, deltaBase64: Buffer.from(chunk.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1').toString('base64') } });
        child.stdout!.on('data', forward);
        child.stderr!.on('data', forward);
        child.stdin!.on('error', () => {});
        child.once('error', () => { children.delete(processId); receive({ id, error: { code: -32000, message: 'spawn' } }); });
        child.once('close', code => {
          if (children.get(processId) !== child) return;
          children.delete(processId);
          reply(id, { exitCode: code ?? -1, stdout: '', stderr: '' });
        });
        return;
      }
      const child = children.get(processId);
      if (method === 'command/exec/write' && child)
        child.stdin!.write(Buffer.from(String(params.deltaBase64), 'base64').toString('utf8').replace(/\r/g, '\n'));
      if (method === 'command/exec/terminate') {
        if (child) void kill(child, 'SIGHUP').then(() => reply(id, {}));
        else reply(id, {});
        return;
      }
      if (child) return reply(id, {});
      if (id !== undefined) receive({ id, error: { code: -32600, message: 'unknown process' } });
    },
    async close() {
      await Promise.all([...children.values()].map(child => kill(child, 'SIGKILL')));
      children.clear();
    },
  };
}
