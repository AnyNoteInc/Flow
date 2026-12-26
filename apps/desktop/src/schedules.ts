import { randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import { readsMailbox, sameRevision, scheduleTrigger, type ScheduleControl, type SchedulePlan, type ScheduleTrigger,
  type ScheduleView, type WorkflowTrigger } from '@flow/shared';
import type { WorkflowDeployments } from './deployments';

export function nextDates(raw: ScheduleTrigger, after = Date.now(), count = 8) {
  const trigger = scheduleTrigger.parse(raw);
  if (/(?:\/0+(?:$|[ ,])|,,|^-|--)/.test(trigger.cron)) throw new Error('Invalid interval');
  const expression = new Cron(trigger.cron, { timezone: trigger.timeZone, paused: true });
  try {
    // During a repeated wall-clock hour Croner returns the first occurrence.
    // Keep it only once. Skip past candidates when resuming in the second hour.
    let next = expression.nextRuns(count, new Date(after));
    if (next[0] && next[0].getTime() <= after) {
      next = expression.nextRuns(count + 180, new Date(after)).filter(d => d.getTime() > after).slice(0, count);
    }
    if (!next.length || !next.every((date, i) => date.getTime() > (next[i - 1]?.getTime() ?? after)))
      throw new Error('No valid upcoming time');
    return next;
  } finally { expression.stop(); }
}
export function firstDate(trigger: WorkflowTrigger, after = Date.now()) {
  return trigger.kind === 'schedule' ? nextDates(trigger, after, 1)[0]!.getTime() : null;
}

interface Options {
  db: Storage;
  deploy: Pick<WorkflowDeployments, 'state' | 'blocked' | 'enqueue'>;
  now?: () => number;
  maintenance?: (time: number) => number | undefined;
  mailReady?: (workflowId: string) => Promise<boolean>;
  changed: () => void;
  /** A deadline came and the process may not start. Called once for a deadline. */
  blocked?: (workflowId: string) => void;
  failed: (workflowId: string) => void;
}

// A deadline whose enqueue failed (engine restarting, version being redeployed)
// is retried for a short grace period instead of being dropped as missed.
const RETRY_WINDOW = 5 * 60_000;
const RETRY_DELAY = 15_000;

// Croner computes instants. A single wake-up in the core coordinates local
// plans and never leaves a background timer for a stopped version.
export function scheduleRunner({ db, deploy, now = () => Date.now(), changed, blocked, failed, maintenance, mailReady }: Options) {
  const store = db.schedules;
  let timer: NodeJS.Timeout | undefined;
  let online = false;
  let asleep = false;
  let closed = false;
  const retrying = new Set<string>();
  const told = new Map<string, string>();
  /** The plans whose mailbox is being asked for right now. */
  const checking = new Map<string, SchedulePlan>();

  function active(plan: SchedulePlan) {
    const latest = db.publications.latest(plan.workflowId);
    const receipt = latest?.card;
    return !!receipt && latest?.stage === 'applied' && receipt.id === plan.activation &&
      receipt.content.action === 'publish' && sameRevision(receipt.content.version, plan.version) &&
      isDeepStrictEqual(receipt.content.trigger, plan.trigger) && deploy.state(plan.workflowId) === 'ready';
  }
  function deliver(plan: SchedulePlan, at: number, checked?: SchedulePlan) {
    const { workflowId, activation, control, version } = plan;
    const origin = { id: randomUUID(), canStart: () => {
      const current = store.get(workflowId);
      return !!current?.enabled && current.control === control && current.activation === activation && active(current);
    } };
    const key = 'schedule.' + activation + '.' + at;
    // The event key survives a crash between enqueue and advance. A repeated
    // deadline is never a second request, even if the previous run failed.
    if (db.runs.scheduled(workflowId, key)) return true;
    const { content } = db.publications.latest(workflowId)!.card;
    if (readsMailbox(content) && !isDeepStrictEqual(checked, plan)) {
      // Do not wait on Codex in the scheduler loop. Other deadlines proceed
      // normally, and a negative result leaves this one for the next tick.
      if (mailReady && !isDeepStrictEqual(checking.get(workflowId), plan)) {
        checking.set(workflowId, plan);
        void checkMail(plan, mailReady);
      }
      return false;
    }
    deploy.enqueue(workflowId, version, { source: 'schedule', project: content.project, key,
      title: content.name, time: new Date(at).toISOString() }, 0, origin);
    return true;
  }
  async function checkMail(plan: SchedulePlan, probe: (id: string) => Promise<boolean>) {
    let ready = false;
    try { ready = await probe(plan.workflowId); } catch { /* Leave the original deadline intact. */ }
    if (checking.get(plan.workflowId) !== plan) return;
    checking.delete(plan.workflowId);
    if (ready && !closed && !asleep && online) {
      // Re-read the publication, permissions, activation, control and deadline.
      // The result only applies to this exact plan in this wake cycle.
      runTick(false, plan);
    }
  }
  function tick(woke = false) { runTick(woke); }
  function runTick(woke: boolean, checked?: SchedulePlan) {
    clearTimeout(timer);
    if (closed || asleep || (!online && !maintenance)) return;
    const time = now();
    let delay = 60_000;
    let updated = false;
    if (maintenance) {
      try {
        const next = maintenance(time);
        if (next !== undefined && next > time) delay = Math.min(delay, next - time);
      } catch { failed('memory-cleanup'); }
    }
    for (const plan of online ? store.list() : []) {
      if (!plan.enabled || plan.nextAt === null) continue;
      if (plan.nextAt > time) { delay = Math.min(delay, plan.nextAt - time); continue; }
      try {
        const attempt = plan.activation + '.' + plan.nextAt;
        if (!active(plan)) {
          if (deploy.state(plan.workflowId) === 'blocked' && told.get(plan.workflowId) !== attempt) {
            told.set(plan.workflowId, attempt);
            blocked?.(plan.workflowId);
          }
          continue;
        }
        const retry = retrying.has(attempt) && time - plan.nextAt <= RETRY_WINDOW;
        const missed = !retry && time - plan.nextAt > (woke ? 0 : 59_999);
        const next = firstDate(plan.trigger, time)!;
        if (!missed || plan.trigger.catchUp) {
          try { if (!deliver(plan, plan.nextAt, checked)) continue; } catch (error) {
            if (time - plan.nextAt >= RETRY_WINDOW) { retrying.delete(attempt); throw error; }
            if (!retrying.has(attempt)) failed(plan.workflowId);
            retrying.add(attempt);
            delay = Math.min(delay, RETRY_DELAY);
            continue;
          }
        }
        retrying.delete(attempt);
        store.advance(plan, next);
        delay = Math.min(delay, next - time);
        updated = true;
      } catch { failed(plan.workflowId); }
    }
    if (updated) changed();
    if (!closed && !asleep && (online || maintenance)) {
      timer = setTimeout(() => tick(), Math.max(10, delay));
      timer.unref();
    }
  }
  function list(): ScheduleView[] {
    return store.list().map(plan => {
      let available = false;
      try { available = online && active(plan); } catch { /* Receipt no longer matches. */ }
      const recent = db.runs.recent({ workflowId: plan.workflowId, limit: 100 }).filter(run => run.event.source === 'schedule')
        .slice(0, 12).map(({ id, status, event }) => ({ id, status, time: new Date(event.time).toISOString() }));
      const next = plan.enabled ? nextDates(plan.trigger, now(), 24).map(date => date.toISOString()) : [];
      return { ...plan, available, blocked: deploy.blocked(plan.workflowId), recent, next };
    });
  }
  return {
    list, tick,
    control(input: ScheduleControl) {
      const plan = store.get(input.workflowId);
      if (!plan || closed || (input.enabled && !active(plan))) throw new Error('Inactive plan');
      store.control(input, input.enabled ? firstDate(plan.trigger, now()) : null);
      checking.delete(input.workflowId);
      changed();
      tick();
    },
    connect() { online = true; tick(true); changed(); },
    disconnect() { online = false; checking.clear(); clearTimeout(timer); if (maintenance) tick(); },
    suspend() { asleep = true; checking.clear(); clearTimeout(timer); },
    resume() { asleep = false; tick(true); },
    close() { closed = true; checking.clear(); clearTimeout(timer); },
  };
}
