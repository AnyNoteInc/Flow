import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { PeerTarget } from '@flow/shared';
import { ConnectionError } from './network.js';

type Program = Extract<PeerTarget, { transport: 'stdio' }>;
const maxMessage = 16 * 1024 * 1024;
const running = new Set<ChildProcess>();
/** `npx` and `uvx` start the server as a child of their own, so the whole group ends together. */
function stop(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (process.platform === 'win32' || !child.pid) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch { /* Nobody is left in the group. */ }
}
process.on('exit', () => { for (const child of running) stop(child, 'SIGKILL'); });

/** One program of the person, exactly as confirmed: no shell, only the variables of `target` (S8-06). */
export class ProgramTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child?: ChildProcess;
  private ended?: Promise<void>;
  private log = '';
  private readonly buffer = new ReadBuffer({ maxBufferSize: maxMessage });
  private broken?: ConnectionError;
  constructor(private readonly target: Program, private readonly grace = 1500, private readonly report: (pid: number, running: boolean) => void = () => { /* Nobody asks. */ }) {}

  /** Why the program is gone, with the last line it wrote about itself. */
  get failure() { return this.broken; }

  async start() {
    const { command, args, cwd, env } = this.target;
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw this.broken = new ConnectionError('folder');
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stderr.setEncoding('utf8').on('data', (text: string) => { this.log = (this.log + text).slice(-4000); });
    child.stdin.on('error', () => { /* The exit says more. */ });
    child.stdout.on('data', (chunk: Buffer) => { this.receive(chunk); });
    this.ended = new Promise(resolve => {
      child.once('exit', () => { stop(child, 'SIGKILL'); });
      child.once('close', () => {
        if (running.delete(child)) this.report(child.pid!, false);
        this.broken ??= new ConnectionError('exited', this.log.split('\n').map(line => line.trim()).findLast(Boolean), true);
        this.buffer.clear();
        resolve();
        this.onclose?.();
      });
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => { running.add(child); this.report(child.pid!, true); resolve(); });
      child.once('error', () => { reject(this.broken ??= new ConnectionError('program')); });
    });
  }

  private receive(chunk: Buffer) {
    try { this.buffer.append(chunk); } catch {
      this.broken = new ConnectionError('tooLarge', undefined, true);
      void this.close();
      return;
    }
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (!message) return;
        this.onmessage?.(message);
      } catch (error) { this.onerror?.(error as Error); /* Some programs greet a person on the same channel. */ }
    }
  }

  async send(message: JSONRPCMessage) {
    const { child } = this;
    const sent = child?.stdin?.writable && await new Promise<boolean>(resolve => { child.stdin!.write(serializeMessage(message), error => { resolve(!error); }); });
    if (sent) return;
    // A program that ends at once refuses the message before its last words are read.
    await this.over(this.grace);
    throw this.broken ?? new ConnectionError('exited');
  }

  private over(time: number) {
    return Promise.race([Promise.resolve(this.ended).then(() => true), new Promise<false>(resolve => { setTimeout(resolve, time, false).unref(); })]);
  }

  async close() {
    const { child } = this;
    if (!child || !running.has(child)) return;
    child.stdin?.end();
    if (await this.over(this.grace / 3)) return;
    stop(child, 'SIGTERM');
    if (await this.over(this.grace * 2 / 3)) return;
    stop(child, 'SIGKILL');
    await this.over(1000);
  }
}
