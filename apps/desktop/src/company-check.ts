import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Storage } from '@flow/db';
import type { RehearsalOptions } from '@flow/engine';
import { saveEvidence } from '@flow/screen';
import { defaultPresets, type ComputerCheckAnswer, type ComputerCheckTask, type ComputerUseStatus, type Verification } from '@flow/shared';
import { FixUnavailable, type CompanyFix } from './company-fix';
import { ownCommand, privateTemp } from './repo-commands';

export interface CheckWindow { snapshot(): Promise<Buffer>; close(): void }
interface Options {
  home: string;
  db: Storage;
  fix: Pick<CompanyFix, 'repository' | 'checkout'>;
  owner: () => string | undefined;
  status: () => Promise<ComputerUseStatus>;
  /** The window «Поток · Проверка» on the local address: no other origin, no permissions, no downloads. */
  window: (address: string, signal: AbortSignal) => Promise<CheckWindow>;
  check: (task: ComputerCheckTask, signal: AbortSignal) => Promise<ComputerCheckAnswer>;
  /** Starting the application; tests replace it. */
  launch?: (command: string, cwd: string, temp: string) => { stop(): void | Promise<void> };
  readyTimeoutMs?: number;
}
const skipped = (message: string): Verification => ({ mode: 'skipped', message, screenshots: [] });

/** The repository's own launch command, as the person approved it: the user's rights, no sandbox. */
export function launchApplication(command: string, cwd: string, temp: string) {
  const { program, args } = ownCommand(command);
  const path = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
  const child: ChildProcess = spawn(program, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true,
    env: { PATH: path, HOME: homedir(), TMPDIR: temp, LANG: process.env.LANG ?? 'en_US.UTF-8', TERM: 'dumb', BROWSER: 'none', NO_COLOR: '1' } });
  child.on('error', () => {});
  /** Signal 0 only asks whether anything of the application still runs. */
  const signal = (name: NodeJS.Signals | 0) => { try { return !!child.pid && process.kill(-child.pid, name); } catch { return false; } };
  return {
    async stop() {
      signal('SIGTERM');
      for (let i = 0; i < 50 && signal(0); i++) await delay(100);
      signal('SIGKILL');
    },
  };
}
const answers = (address: string) => new Promise<boolean>(resolve => {
  const call = request(address, { method: 'GET', timeout: 2000 }, response => { response.resume(); resolve(true); });
  call.on('error', () => resolve(false));
  call.on('timeout', () => { call.destroy(); resolve(false); });
  call.end();
});
async function answering(address: string, timeoutMs: number, signal: AbortSignal) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    signal.throwIfAborted();
    if (await answers(address)) return;
    await delay(1000, undefined, { signal });
  }
  throw new Error('Application did not answer');
}

/**
 * S6-17.3d3: the interface check outside the test profile. After review, an Inbox card shows the diff,
 * the launch command and the address. Only after the person approves it does the core start the
 * application, open the check window, and let Codex with computer use reproduce the error there.
 * What starts is what the card showed: its commands, its address and its diff in a new checkout (S6-15).
 */
export function companyCheck(options: Options) {
  const { db, fix } = options;
  async function available() {
    if (!db.access.application()) return false;
    const current = await options.status().catch(() => undefined);
    return !!current && !current.simulated && current.reason === 'ready' && db.access.application();
  }
  const permission: NonNullable<RehearsalOptions['permission']> = async (run, signal, work) => {
    const item = fix.repository(run);
    if (!item?.launch || !item.address || !run.event.issue || !work?.diff || !await available()) return;
    signal.throwIfAborted();
    const identity = options.owner();
    if (!identity) throw new Error('Missing reviewer');
    const thread = randomUUID();
    const card = db.inbox.create(run.id, {
      kind: 'computer', threadId: thread,
      action: 'Запустить приложение ' + item.id + ' с изменениями прогона и проверить исправление ' + run.event.issue.shortId +
        ' через Computer Use? Приложение запустится с вашими правами, без песочницы.',
      launch: { ...(item.setup && { setup: item.setup }), command: item.launch, address: item.address, diff: work.diff },
    }, identity);
    return { thread, card: card.id, digest: card.digest };
  };
  const verify: NonNullable<RehearsalOptions['verify']> = async (run, round, grant, signal, _workspace, guard) => {
    const content = db.inbox.get(grant.card).content;
    const launch = content.kind === 'computer' ? content.launch : undefined;
    const issue = run.event.issue;
    if (!fix.repository(run) || !launch || !issue || !db.inbox.granted(run.id, grant.card, grant.thread, grant.digest))
      return skipped('Вы отклонили запуск приложения. Проверка интерфейса пропущена.');
    if (!await available()) return skipped('Computer Use недоступен. Проверка интерфейса пропущена.');
    await guard();
    signal.throwIfAborted();
    // Otherwise the check would look at someone else's application on this port.
    if (await answers(launch.address)) return skipped('На адресе приложения уже отвечает другая программа. Проверка интерфейса пропущена.');
    let path: string;
    try { path = await fix.checkout(run, launch.diff, launch.setup, signal); }
    catch (error) {
      if (error instanceof FixUnavailable && error.reason === 'setup') return skipped('Команда подготовки не выполнилась в чистой копии. Проверка интерфейса пропущена.');
      throw error;
    }
    signal.throwIfAborted();
    const temp = await privateTemp(options.home);
    const app = (options.launch ?? launchApplication)(launch.command, path, temp.path);
    let window: CheckWindow | undefined;
    try {
      await answering(launch.address, options.readyTimeoutMs ?? 120_000, signal);
      window = await options.window(launch.address, signal);
      const before = await window.snapshot();
      const preset = (db.getSettings('codex').presets ?? defaultPresets).reviewer;
      const answer = await options.check({ runId: run.id, threadId: grant.thread, model: preset.model, address: launch.address,
        issue: { shortId: issue.shortId, title: run.event.title } }, signal);
      const after = await window.snapshot();
      await guard();
      signal.throwIfAborted();
      if (before.equals(after)) return skipped('Окно не изменилось за проверку. ' + answer.report.slice(0, 180));
      const screenshots = await saveEvidence(options.home, run.id, round, { before, after }, signal,
        { before: 'До проверки', after: 'После проверки' });
      return { mode: answer.passed ? 'passed' : 'failed', message: answer.report, screenshots };
    } finally {
      window?.close();
      await app.stop();
      await temp.remove();
    }
  };
  return { permission, verify, available };
}
