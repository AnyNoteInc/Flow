import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import type { Redactor } from '@flow/logging';
import { knownRunner, testVerdict } from '@flow/shared';

export interface CommandResult { ok: boolean; code: number | null; output: string; seconds: number }
const tail = 16_384;

/** A saved command as a program and its arguments. Never a shell, never a path (repositories.ts). */
export function commandWords(command: string) {
  const [program, ...args] = command.split(' ');
  if (!command || !program || !knownRunner(command)) throw new Error('Unknown build tool');
  return { program, args };
}

// Only what build tools need: no tokens, cookies or proxies of the app's own environment.
function environment(): NodeJS.ProcessEnv {
  const path = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
  return { PATH: path, HOME: homedir(), LANG: process.env.LANG ?? 'en_US.UTF-8', TERM: 'dumb', CI: '1', NO_COLOR: '1' };
}

function execute(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<CommandResult>(resolve => {
    const started = Date.now();
    let output = '';
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    const keep = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-tail); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const stop = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const done = (code: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ ok: code === 0 && !signal?.aborted, code, output, seconds: Math.round((Date.now() - started) / 1000) });
    };
    child.on('error', () => done(null));
    child.on('close', done);
  });
}

/**
 * S6-17.3d2: the commands of a company repository. Setup runs once, on the fetched branch before the
 * developer changes anything, with the network a package manager needs. Tests run after every change
 * of the agent inside the Codex sandbox: writes only in the worktree and temporary folders, no network.
 */
export function repositoryCommands(options: { codex: string; codexHome: string; timeoutMs?: number }) {
  const limit = options.timeoutMs ?? 900_000;
  return {
    setup(command: string, cwd: string, signal?: AbortSignal) {
      const { program, args } = commandWords(command);
      return execute(program, args, cwd, environment(), limit, signal);
    },
    test(command: string, cwd: string, signal?: AbortSignal) {
      const { program, args } = commandWords(command);
      return sandboxed(options.codex, options.codexHome, cwd, program, args, limit, signal);
    },
  };
}
export function sandboxed(codex: string, codexHome: string, cwd: string, program: string, args: string[], timeoutMs = 900_000, signal?: AbortSignal) {
  // The profile gives agents' shells an empty environment, and the sandbox command follows it: without
  // PATH no build tool is found (S6-17.7). What environment() passes is already only what tools need.
  return execute(codex, ['sandbox', '-c', 'shell_environment_policy.inherit="all"', '-P', ':workspace', '-C', cwd, '--', program, ...args], cwd,
    { ...environment(), CODEX_HOME: codexHome }, timeoutMs, signal);
}

/** The test result as evidence for the reviewer and the Inbox: a verdict and the last lines of output. */
export function testLines(command: string, result: CommandResult, redactor: Pick<Redactor, 'text'>) {
  const verdict = command + ' · ' + (result.ok ? 'пройдены за ' + result.seconds + ' с' :
    result.code === null ? testVerdict.unfinished : testVerdict.failed + ', код ' + result.code);
  const lines = result.ok ? [] : redactor.text(result.output, tail).split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-8);
  return [verdict, ...lines].map(line => line.slice(0, 240));
}
