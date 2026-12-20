import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Storage } from '@flow/db';
import type { RehearsalOptions } from '@flow/engine';
import { saveEvidence } from '@flow/screen';
import { defaultPresets, type ComputerCheckAnswer, type ComputerCheckTask, type ComputerUseStatus, type Verification } from '@flow/shared';
import type { CompanyFix } from './company-fix';
import { commandWords } from './repo-commands';

export interface CheckWindow { snapshot(): Promise<Buffer>; close(): void }
interface Options {
  home: string;
  db: Storage;
  fix: Pick<CompanyFix, 'repository'>;
  owner: () => string | undefined;
  status: () => Promise<ComputerUseStatus>;
  /** The window «Поток · Проверка» on the local address: no other origin, no permissions, no downloads. */
  window: (address: string, signal: AbortSignal) => Promise<CheckWindow>;
  check: (task: ComputerCheckTask, signal: AbortSignal) => Promise<ComputerCheckAnswer>;
  /** Starting the application; tests replace it. */
  launch?: (command: string, cwd: string) => { stop(): void };
  readyTimeoutMs?: number;
}
const skipped = (message: string): Verification => ({ mode: 'skipped', message, screenshots: [] });

/** The repository's own launch command, as the person approved it: the user's rights, no sandbox. */
export function launchApplication(command: string, cwd: string) {
  const { program, args } = commandWords(command);
  const path = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
  const child: ChildProcess = spawn(program, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true,
    env: { PATH: path, HOME: homedir(), LANG: process.env.LANG ?? 'en_US.UTF-8', TERM: 'dumb', BROWSER: 'none', NO_COLOR: '1' } });
  child.on('error', () => {});
  return { stop() { try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); } } };
}
async function answering(address: string, timeoutMs: number, signal: AbortSignal) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    signal.throwIfAborted();
    const ok = await new Promise<boolean>(resolve => {
      const call = request(address, { method: 'GET', timeout: 2000 }, response => { response.resume(); resolve(true); });
      call.on('error', () => resolve(false));
      call.on('timeout', () => { call.destroy(); resolve(false); });
      call.end();
    });
    if (ok) return;
    await delay(1000, undefined, { signal });
  }
  throw new Error('Application did not answer');
}

/**
 * S6-17.3d3: the interface check outside the test profile. After review, an Inbox card shows the diff,
 * the launch command and the address. Only after the person approves it does the core start the
 * application, open the check window, and let Codex with computer use reproduce the error there.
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
      action: 'Запустить приложение ' + item.id + ' из рабочей копии прогона и проверить исправление ' + run.event.issue.shortId +
        ' через Computer Use? Приложение запустится с вашими правами, без песочницы.',
      launch: { command: item.launch, address: item.address, diff: work.diff },
    }, identity);
    return { thread, card: card.id, digest: card.digest };
  };
  const verify: NonNullable<RehearsalOptions['verify']> = async (run, round, grant, signal, workspace, guard) => {
    const item = fix.repository(run);
    const issue = run.event.issue;
    if (!item?.launch || !item.address || !issue || !db.inbox.granted(run.id, grant.card, grant.thread, grant.digest))
      return skipped('Вы отклонили запуск приложения. Проверка интерфейса пропущена.');
    if (!await available()) return skipped('Computer Use недоступен. Проверка интерфейса пропущена.');
    await guard();
    signal.throwIfAborted();
    const app = (options.launch ?? launchApplication)(item.launch, join(options.home, workspace, 'worktrees', run.id));
    let window: CheckWindow | undefined;
    try {
      await answering(item.address, options.readyTimeoutMs ?? 120_000, signal);
      window = await options.window(item.address, signal);
      const before = await window.snapshot();
      const preset = (db.getSettings('codex').presets ?? defaultPresets).reviewer;
      const answer = await options.check({ runId: run.id, threadId: grant.thread, model: preset.model, address: item.address,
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
      app.stop();
    }
  };
  return { permission, verify, available };
}
