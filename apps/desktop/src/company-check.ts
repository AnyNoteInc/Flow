import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Storage } from '@flow/db';
import type { RehearsalOptions } from '@flow/engine';
import { saveEvidence } from '@flow/screen';
import { defaultPresets, type InterfaceCheckAnswer, type InterfaceCheckTask, type ToolSubject, type Verification } from '@flow/shared';
import { FixUnavailable, type CompanyFix } from './company-fix';
import { ownCommand, privateTemp } from './repo-commands';

/** What the person sees of the check's tab; nothing while the panel «Браузер» does not show it. */
export interface CheckTab { snapshot(): Promise<Buffer | undefined>; close(): void }
interface Options {
  home: string;
  db: Storage;
  fix: Pick<CompanyFix, 'repository' | 'checkout'>;
  owner: () => string | undefined;
  /**
   * S7-13: the run's tab of the built-in browser on the local address, with a profile of its own in memory: no cookies
   * of the person, no permissions, no downloads, no popups, and no request to another origin.
   */
  tab: (run: { id: string; name: string }, address: string, signal: AbortSignal) => Promise<CheckTab>;
  check: (task: InterfaceCheckTask, signal: AbortSignal, job: { workflowId: string }) => Promise<InterfaceCheckAnswer>;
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
 * application, open the check's tab, and let Codex reproduce the error there.
 * What starts is what the card showed: its commands, its address and its diff in a new checkout (S6-15).
 * S7-13: Codex works with the tools of the built-in browser in a tab of the run, not with computer use in a window of
 * Flow: computer use would see every window of the application, the Inbox and the terminals among them.
 */
export function companyCheck(options: Options) {
  const { db, fix } = options;
  /** The checks that run now, by run: only their thread gets the browser tools, and only on their address. */
  const running = new Map<string, { threadId: string; owner: string; name: string; origin: string; acted: boolean; forms: Set<string> }>();
  async function available() {
    return db.access.application();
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
        ' во встроенном браузере? Приложение запустится с вашими правами, без песочницы.' +
        // At most 320 characters with the longest id, issue and address.
        ' Проверка может без подтверждения отправить до пяти форм приложения на ' + new URL(item.address).host + '.',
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
    if (!await available()) return skipped('Проверка приложений выключена. Проверка интерфейса пропущена.');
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
    // Before the launch: past it, only the finally below stops the application and removes its temp folder.
    const owner = options.owner();
    if (!owner) throw new Error('Missing reviewer');
    const entry = { threadId: grant.thread, owner, name: ('Проверка ' + issue.shortId).slice(0, 100), origin: new URL(launch.address).origin, acted: false,
      forms: new Set<string>() };
    const temp = await privateTemp(options.home);
    let app: { stop(): void | Promise<void> };
    try { app = (options.launch ?? launchApplication)(launch.command, path, temp.path); }
    catch (error) { await temp.remove(); throw error; }
    let tab: CheckTab | undefined;
    try {
      await answering(launch.address, options.readyTimeoutMs ?? 120_000, signal);
      tab = await options.tab({ id: run.id, name: entry.name }, launch.address, signal);
      const before = await tab.snapshot();
      const preset = (db.getSettings('codex').presets ?? defaultPresets).reviewer;
      running.set(run.id, entry);
      const answer = await options.check({ runId: run.id, threadId: grant.thread, model: preset.model, address: launch.address,
        issue: { shortId: issue.shortId, title: run.event.title } }, signal, { workflowId: run.workflowId });
      running.delete(run.id);
      const after = await tab.snapshot();
      await guard();
      signal.throwIfAborted();
      // As the window of S6-17 had to change: a check that did nothing on the page has checked nothing.
      if (!entry.acted || (before && after && before.equals(after))) return skipped('Вкладка не изменилась за проверку. ' + answer.report.slice(0, 180));
      // Pictures exist only while the panel «Браузер» shows the tab: a run may go on with the window closed.
      const screenshots = before && after ? await saveEvidence(options.home, run.id, round, { before, after }, signal,
        { before: 'До проверки', after: 'После проверки' }) : [];
      return { mode: answer.passed ? 'passed' : 'failed', message: answer.report, screenshots };
    } finally {
      if (running.get(run.id) === entry) running.delete(run.id);
      tab?.close();
      await app.stop();
      await temp.remove();
    }
  };
  /**
   * The check a gateway subject belongs to: the reviewer thread of a running check, of the account that started it,
   * while its run still runs. The browser tools then act only in its tab and on its address.
   */
  function subject(value: ToolSubject) {
    const entry = value.runId ? running.get(value.runId) : undefined;
    if (!entry || value.area !== 'browser' || value.role !== 'reviewer' || value.threadId !== entry.threadId || value.account !== entry.owner ||
        entry.owner !== options.owner() || !db.access.application()) return undefined;
    try {
      const run = db.runs.get(value.runId!);
      if (run.status !== 'running' || run.workflowId !== value.workflowId) return undefined;
    } catch { return undefined; }
    return { id: value.runId!, name: entry.name, origin: entry.origin, acted: () => { entry.acted = true; }, forms: entry.forms };
  }
  return { permission, verify, available, subject };
}
