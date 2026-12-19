import type { Storage } from '@flow/db';
import { commSchedule, type CommRules, type CommTarget } from '@flow/shared';
import { firstDate } from './schedules';

type Mailbox = ReturnType<Storage['comms']>;
type Allowed = (t: CommTarget) => boolean;
const nextDaily = (rules: CommRules, time: number) => rules.daily ?
  firstDate({ kind:'schedule',timeZone:rules.timeZone,cron:'0 18 * * *',catchUp:true },time) : null;

export function commCalendar(store: Mailbox, allowed: Allowed) {
  function visible() {
    return store.list({generation:0,channel:'telegram'},allowed).rows.filter(row => row.status !== 'removed');
  }
  function read() {
    const plan = store.policy.plan();
    const latest = plan.rules.daily && store.policy.latest();
    if (!latest) return commSchedule.parse(plan);
    const valid = new Set<string>(JSON.parse(latest.refs));
    const rows = visible().filter(row => valid.has(row.digest));
    return commSchedule.parse(rows.length ? { ...plan,digest:{at:latest.at,rows} } : plan);
  }
  function update(rules: CommRules, now = Date.now()) {
    store.policy.save(rules,nextDaily(rules,now),now);
  }
  function tick(now: number,ready = true) {
    const wake = store.wake(allowed,now);
    const { rules,next } = store.policy.plan();
    let at = next, changed = wake.due.length > 0;
    if (ready && rules.daily && next !== null && next <= now) {
      // At most one catch-up after sleep. Never copy raw text or re-read the
      // channel on a timer. Show only currently accessible, unchanged items.
      const rows = visible();
      at = nextDaily(rules,now)!;
      store.policy.record(next,at,rows.map(row=>row.digest));
      changed = true;
    }
    const date = Math.min(wake.next,at !== null && at > now ? at : Infinity);
    return { next:Number.isFinite(date) ? date : undefined,changed,due:wake.due };
  }
  return { read,update,tick };
}
