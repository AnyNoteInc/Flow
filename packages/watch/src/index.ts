export * from './rules.js';
export * from './observer.js';

import { randomUUID } from 'node:crypto';
import type { MessageNotice, Storage } from '@flow/db';
import {
  commThreadKey,type CommPost,watchDefinition, watchInput, watchPatch, watchVerdict, watchCheck,
  type SourceKind, type WatchDefinition, type WatchInput, type WatchHit,
  type WatchPatch, type WatchView, type WatchRef, type WatchCheck, type WatchVerdict, type RoutedEvent,
} from '@flow/shared';

const day = 86_400_000;
type Origin = Pick<WatchDefinition, 'creator' | 'runId' | 'threadId'>;
type Limits = { maximum: number; days: number; semantic: boolean };
export interface WatchOptions {
  store: Storage['watches'];
  limits: () => Limits;
  current: () => string | undefined;
  telegramReady?:()=>boolean;
  permitted: (owner: string, item: WatchDefinition) => boolean;
  check: (owner: string, input: WatchCheck, signal: AbortSignal) => Promise<WatchVerdict>;
  notify: (owner?: string, hit?: WatchHit) => void;
  sensitive: (text: string) => boolean;
  failed: () => void;
  now?: () => number;
}

export function exact(item: WatchDefinition, event: RoutedEvent, previous: string | null) {
  const { condition } = item;
  const actor = event.change?.actor;
  if (item.source !== event.source || item.target !== event.externalId || item.project !== event.project ||
      condition.event !== event.eventType || condition.field !== event.change?.field || event.change?.baseline ||
      !actor || actor === 'self' || (condition.author && condition.author !== actor)) return false;
  if (condition.value && (condition.value !== event.state || previous === condition.value)) return false;
  if (condition.contains && !event.title.toLowerCase().includes(condition.contains.toLowerCase())) return false;
  if (condition.event.endsWith('.comment')) return !!event.change?.commentId && previous !== event.change.commentId;
  if (condition.event === 'jql.added') return !!event.state && previous !== event.state;
  if (condition.event === 'issue.frequency') return (event.change?.current ?? 0) > (event.change?.previous ?? 0);
  return true;
}

export function exactReply(item:WatchDefinition,anchor:CommPost,event:MessageNotice) {
  const {post,thread}=event;
  const {target,actor}=post;
  const {condition}=item;
  if (['service','deleted'].includes(anchor.kind) || thread!==item.target || item.source!==target.channel || anchor.self || post.self || actor==='self' ||
      post.revision!==1 || anchor.externalId===post.externalId || post.at<=anchor.at ||
      commThreadKey(anchor.target)!==commThreadKey(target) || !['mention','message'].includes(post.kind) ||
      actor!==anchor.actor || condition.author && actor!==condition.author ||
      condition.contains && !post.text.toLowerCase().includes(condition.contains.toLowerCase())) return false;
  const previous=anchor.target;
  switch(target.channel) {
    case 'mail': {
      const subject=(text:string)=>text.trim().replace(/^(?:(?:re|ответ|отв)\s*:\s*)+/i,'').toLowerCase();
      return previous.channel==='mail' && previous.from===target.from && subject(previous.subject)===subject(target.subject) &&
        target.references.includes(previous.parent) && condition.event==='mail.reply';
    }
    case 'mattermost': return condition.event==='mattermost.mention' ? post.kind==='mention' :
      condition.event==='mattermost.reply' && target.sender==='user';
    case 'telegram': return condition.event==='telegram.reply' && actor==='tg-'+target.peer;
  }
}

export function createWatcher(options: WatchOptions) {
  const { store, permitted, notify, now = Date.now } = options;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let asleep = false;
  let working: Promise<void> | undefined;
  let active: { id: string; abort: AbortController } | undefined;
  function checkAlive() {
    if (closed) throw new Error('Watcher closed');
  }
  function validate(item: WatchDefinition) {
    const { semantic } = options.limits();
    if ((!semantic && item.condition.meaning) || options.sensitive(JSON.stringify(item)))
      throw new Error('Unavailable observation');
  }
  function emit(items: { owner: string; hit: WatchHit }[]) {
    for (const { owner, hit } of items) {
      if (active?.id === hit.watchId) active.abort.abort();
      notify(owner, hit);
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (closed || asleep) return;
    const next = store.active()[0];
    if (!next) return;
    const wait = Math.max(1, Math.min(day, Date.parse(next.item.expiresAt) - now()));
    timer = setTimeout(() => {
      try { tick(); } catch { options.failed(); }
    }, wait);
    timer.unref();
  }
  function tick() {
    if (closed || asleep) return;
    emit(store.expire(now()));
    schedule();
  }

  // Persist candidates before acknowledging the page. A verdict has no
  // authority to change the recorded condition, action or deadline.
  async function drain() {
    while (!closed && !asleep) {
      const owner = options.current();
      if (!owner) return;
      const work = store.check(owner,options.telegramReady?.()===false);
      if (!work) return;
      const { item, eventId, event } = work;
      if (Date.parse(item.expiresAt) <= now()) { tick(); continue; }
      const abort = new AbortController();
      active = { id: item.id, abort };
      let verdict: WatchVerdict | 'denied' | 'check' = 'denied';
      try {
        if (permitted(owner, item) && options.limits().semantic) {
          if (options.sensitive(event.title)) throw new Error('Private content');
          const request = watchCheck.parse({ meaning: item.condition.meaning, text: event.title.slice(0,320).trim() });
          if (options.sensitive(JSON.stringify(request))) throw new Error('Unsafe input');
          const result = watchVerdict.parse(await options.check(owner, request, abort.signal));
          if (options.sensitive(result.summary)) throw new Error('Unsafe verdict');
          verdict = result;
        }
      } catch { verdict = 'check'; }
      finally { active = undefined; }
      if (closed || asleep) return;
      if (abort.signal.aborted || owner !== options.current()) continue;
      if (!permitted(owner, item) || !options.limits().semantic) verdict = 'denied';
      const hit = store.resolve(owner, item, eventId, now(), verdict);
      notify(owner, hit);
      schedule();
    }
  }
  function pump() {
    if (working || closed || asleep) return;
    const user = options.current();
    if (!user || !store.check(user,options.telegramReady?.()===false)) return;
    let failed = false;
    working = drain().catch(() => { failed = true; options.failed(); }).finally(() => {
      working = undefined;
      if (!failed) pump();
    });
  }
  function modify(owner: string, ref: WatchRef, patch: Partial<WatchDefinition>) {
    const fields: Partial<WatchView> = store.get(owner, ref.id);
    delete fields.checkedAt;
    delete fields.error;
    const updated = watchDefinition.parse({ ...fields, ...patch });
    if (updated.status !== 'cancelled') validate(updated);
    const next = store.revise(owner, ref, patch, now(), !permitted(owner, updated));
    if (active?.id === ref.id) active.abort.abort();
    notify(owner);
    schedule();
    pump();
    return next;
  }
  store.restore(now(), permitted);
  tick();
  pump();
  return {
    get: store.get, list: store.list, hits: store.hits,
    create(owner: string, input: WatchInput, origin: Origin, requestId?: string) {
      checkAlive();
      tick();
      const spec = watchInput.parse(input);
      const { days, maximum } = options.limits();
      const time = now();
      const item = watchDefinition.parse({ ...spec, ...origin, status: 'waiting', createdAt: new Date(time).toISOString(),
        expiresAt: spec.expiresAt ?? new Date(time + days * day).toISOString(), id: requestId ?? randomUUID(), revision: 1 });
      validate(item);
      if (requestId) {
        // The configuration WAL may have survived an interrupted approval.
        // Bind an agent-created watch to the same immutable request identity.
        const previous = store.list(owner).find(value => value.id === requestId);
        if (previous) {
          if (previous.creator !== 'agent' || previous.threadId !== origin.threadId || previous.runId !== origin.runId ||
              previous.source !== spec.source || previous.target !== spec.target) throw new Error('Mismatched observation');
          return previous;
        }
      }
      const result = store.create(owner, item, maximum, time, !permitted(owner, item));
      notify(owner);
      schedule();
      return result;
    },
    update(owner: string, id: string, input: WatchPatch) {
      checkAlive();
      tick();
      if (store.get(owner, id).creator === 'process') throw new Error('Immutable process wait');
      const { revision, ...patch } = watchPatch.parse(input);
      return modify(owner, { id, revision }, patch);
    },
    // The queue already made the run terminal. Do not tick unrelated timers
    // between observing its pending state and withdrawing this single watch.
    cancelRun(owner: string, id: string, runId: string) {
      checkAlive();
      const saved = store.get(owner, id);
      if (saved.creator !== 'process' || saved.runId !== runId) throw new Error('Outside process scope');
      if (saved.status === 'waiting') modify(owner, saved, { status: 'cancelled' });
    },
    cancel(owner: string, ref: WatchRef) {
      checkAlive();
      tick();
      return modify(owner, ref, { status: 'cancelled' });
    },
    observe(id: string) {
      checkAlive();
      tick();
      emit(store.observe(id, now(), (owner, item, event, previous) => {
        if (!permitted(owner, item) || (item.condition.meaning && !options.limits().semantic)) return 'denied';
        if (!exact(item, event, previous)) return 'ignore';
        return item.condition.meaning ? 'check' : 'match';
      }));
      schedule();
      pump();
    },
    message(owner:string,id:string) {
      checkAlive();
      if (owner!==options.current()) throw new Error('Changed owner');
      tick();
      emit(store.observeMessage(owner,id,now(),(item,anchor,event)=>{
        if (!permitted(owner,item) || (item.condition.meaning && !options.limits().semantic)) return 'denied';
        if (!exactReply(item,anchor,event)) return 'ignore';
        return item.condition.meaning?'check':'match';
      }));
      schedule();
      pump();
    },
    checked(source: SourceKind, online: boolean) {
      if (closed) return;
      store.checked(source, now(), online);
      notify();
      pump();
    },
    tick,
    session() { active?.abort.abort(); pump(); },
    permissions() {
      checkAlive();
      active?.abort.abort();
      store.permissions((owner, item) => permitted(owner, item) && (!item.condition.meaning || options.limits().semantic),options.current(),now(),options.telegramReady?.()===false);
      notify();
      pump();
    },
    suspend() { asleep = true; clearTimeout(timer); active?.abort.abort(); },
    resume() { asleep = false; tick(); pump(); },
    async idle() { while (working) await working; },
    async close() {
      closed = true;
      active?.abort.abort();
      clearTimeout(timer);
      await working;
    },
  };
}
export type Watcher = ReturnType<typeof createWatcher>;
