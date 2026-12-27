import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FoundHit, ObservationStore, ObservationWork } from '@flow/db';
import {
  fitsCard, observationCheck, observationDefinition, observationInput, observationPatch, observationPlace, plainText, withoutCode, type FailedReading, type ObservationCheck, type ObservationDefinition,
  type ObservationHit, type ObservationInput, type ObservationPatch, type ObservationPlace, type ObservationProbe, type ObservationRule, type ObservationSubject,
  type ObservationTrouble, type ObservationView, type Reading, type WatchRef, type WatchVerdict,
} from '@flow/shared';
import { fingerprint, holdsNow, judge, numberOf, summary } from './rules.js';

// S8-10: when each observation is read, what comes of it and when Codex is asked. The reading itself, the model and the
// clock belong to the caller, so this file does no input or output of its own.
const minute = 60_000, day = 86_400_000, longest = 6 * 3_600_000, trialLife = 5 * minute;
export type ReadTarget = Pick<ObservationWork, 'owner' | 'place' | 'tag'> & { subject: ObservationSubject; rule?: ObservationRule };
export type ReadResult = Reading | 'same' | FailedReading;
export interface ObserverOptions {
  store: ObservationStore;
  limits: () => { maximum: number; days: number; semantic: boolean; checks: { each: number; day: number } };
  current: () => string | undefined;
  read: (target: ReadTarget, signal: AbortSignal) => Promise<ReadResult>;
  check: (owner: string, input: ObservationCheck, item: ObservationWork['item'], signal: AbortSignal) => Promise<WatchVerdict>;
  /** Takes a place among the Codex processes that no run waits for and gives its release; undefined when there is none now. */
  slot?: () => (() => void) | undefined;
  notify: (owner?: string, hit?: ObservationHit) => void;
  sensitive: (text: string) => boolean;
  failed: () => void;
  now?: () => number;
  /** Between the two trial readings of the form. */
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export type Refused = 'long' | 'limit' | 'late' | 'secret' | 'words' | 'stale';
const lanes = { web: 4, tool: 2, login: 1, app: 1, local: 2 };
const laneOf = (subject: ObservationSubject): keyof typeof lanes => subject.kind === 'page' ? subject.login ? 'login' : 'web' :
  subject.kind === 'tool' || subject.kind === 'app' ? subject.kind : subject.kind === 'path' || subject.kind === 'repository' ? 'local' : 'web';
const troubleText: Record<ObservationTrouble, string> = {
  signin: 'Адрес открывается только после входа. Войдите и включите «С моим входом».', access: 'Доступ закрыт: у вас нет прав на просмотр.',
  offline: 'Адрес не отвечает несколько проверок подряд.', quota: 'Сервер ограничил число запросов.', gone: 'Не найдено: это удалили, перенесли или закрыли от вас.',
  variable: 'В ссылке есть значение переменной, которого нет среди сохранённых на доске Grafana.',
  sends: 'Страница показывает себя, только если что-то отправит серверу. «Поток» при чтении ничего не отправляет.', unsupported: 'Прочитать это не получается.', check: 'В прочитанном больше нет того, что сравнивает условие.', budget: 'Проверки через Codex на сегодня закончились.',
};
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Aborted')); }, { once: true });
});
const today = (time: number) => {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
};

export function createObserver(options: ObserverOptions) {
  const { store, notify, now = Date.now, pause = wait } = options;
  const active = new Map<string, { lane: keyof typeof lanes; abort: AbortController; work: Promise<void> }>();
  let timer: NodeJS.Timeout | undefined, closed = false, asleep = false;
  let asking: { id: string; abort: AbortController; work: Promise<void> } | undefined, askAgain = 0;
  const attempts = new Map<string, number>();
  /** Observations whose next reading could not be written down, until when they rest. */
  const held = new Map<string, number>();
  let stuck = false;
  // What the form read last. A condition the person is still typing is tried on it, not on the server again.
  let trial: { owner: string; subject: ObservationSubject; reading: Reading; restless: boolean; at: number } | undefined;

  function emit(items: FoundHit[]) {
    for (const { owner, hit } of items) safely(() => { notify(owner, hit); });
  }
  function schedule() {
    clearTimeout(timer);
    if (closed || asleep) return;
    const owner = options.current(), time = now();
    let next = safely(() => store.next(owner)) ?? (stuck ? time + minute : undefined);
    if (askAgain) next = Math.min(next ?? askAgain, askAgain);
    if (next === undefined) return;
    // What is due but waits for a free lane is taken up when a reading ends.
    timer = setTimeout(tick, Math.min(day, next > time ? next - time : !active.size && (stuck || held.size) ? minute : 1000));
    timer.unref();
  }
  /** The store may fail for a while, or for one row for good. Neither stops the application, the clock or the other observations. */
  function safely<T>(work: () => T): T | undefined {
    try { return work(); } catch { stuck = true; options.failed(); return undefined; }
  }
  function tick() {
    if (closed || asleep) return;
    stuck = false;
    safely(() => { store.rewind(now()); });
    const ended = safely(() => store.expire(now())) ?? [];
    for (const { hit } of ended) drop(hit.watchId);
    emit(ended);
    pump();
    schedule();
  }
  function drop(id: string) {
    active.get(id)?.abort.abort();
    if (asking?.id === id) asking.abort.abort();
  }
  function pump() {
    const owner = options.current();
    if (closed || asleep || !owner) return;
    const time = now();
    for (const item of safely(() => store.due(owner, time)) ?? []) {
      const lane = laneOf(item.item.subject), until = held.get(item.item.id) ?? 0;
      if (time < until && until - time <= item.item.everyMinutes * minute) continue;
      held.delete(item.item.id);
      if (active.has(item.item.id) || [...active.values()].filter(entry => entry.lane === lane).length >= lanes[lane]) continue;
      start(item);
    }
    safely(ask);
  }
  function start(item: ObservationWork) {
    const id = item.item.id, abort = new AbortController();
    const work = perform(item, abort.signal).catch(() => {
      if (abort.signal.aborted) return;
      options.failed();
      // What came of the reading could not be saved: not at once again, whether or not the store can say so.
      const until = now() + item.item.everyMinutes * minute;
      try { store.postpone(id, until); } catch { held.set(id, until); }
    }).finally(() => {
      active.delete(id);
      if (!closed) { pump(); schedule(); }
    });
    active.set(id, { lane: laneOf(item.item.subject), abort, work });
    return work;
  }
  async function perform({ owner, item, place, tag, before, failures }: ObservationWork, signal: AbortSignal) {
    const every = item.everyMinutes * minute;
    let result: ReadResult;
    try { result = await options.read({ owner, subject: item.subject, rule: item.rule, place, ...(before && tag && { tag }) }, signal); }
    catch { result = { failed: 'offline' }; }
    if (closed || signal.aborted || options.current() !== owner) return;
    const time = now();
    const trouble = (reason: ObservationTrouble, retryAfter?: number) => {
      const late = retryAfter ? Math.max(minute, retryAfter * 1000) : Math.max(every, Math.min(longest, every * 2 ** Math.min(failures + 1, 20)));
      const hit = store.failed(owner, item, reason, time + late, time, troubleText[reason]);
      emit(hit ? [hit] : []);
      notify(owner);
    };
    if (result === 'same') { store.unchanged(owner, item, time + every, time); return notify(owner); }
    if ('failed' in result) return trouble(result.failed, result.retryAfter);
    if (options.sensitive([result.title, result.text, JSON.stringify(result.facts)].join('\n'))) return trouble('check');
    const judged = judge(item.subject.kind, item.rule, result, before, item.creator === 'process');
    if (judged.outcome === 'check') return trouble('check');
    const hit = store.record(owner, item, result, { outcome: judged.outcome, fingerprint: judged.fingerprint, holds: judged.holds,
      summary: summary(item.subject.kind, item.rule, result, before) }, time + every, time);
    emit(hit ? [hit] : []);
    notify(owner);
  }

  // Codex is asked about one change at a time, and only within the day's budget.
  function ask() {
    const owner = options.current(), time = now();
    if (askAgain - time > day) askAgain = 0;
    if (asking || closed || asleep || !owner || time < askAgain) return;
    askAgain = 0;
    const { semantic, checks } = options.limits(), date = today(time);
    const each = semantic ? checks.each : 0, total = semantic ? checks.day : 0;
    const question = store.question(owner, date, each);
    const tomorrow = () => { const next = new Date(time); next.setHours(24, 0, 5, 0); return next.getTime(); };
    if (!question) { store.outOfBudget(owner); return; }
    const release = options.slot?.();
    if (options.slot && !release) { askAgain = time + minute; return; }
    let paid: boolean;
    try { paid = store.spend(question.item.id, date, each, total); } catch (error) { release?.(); throw error; }
    if (!paid) {
      release?.();
      store.outOfBudget(owner);
      askAgain = tomorrow();
      return notify(owner);
    }
    const { item, seq } = question, abort = new AbortController(), key = item.id + ':' + seq;
    const { signal } = abort;
    const work = (async () => {
      const rule = item.rule.kind === 'words' ? item.rule.text : '';
      const facts = question.title + '\n';
      const input = observationCheck.parse({ condition: rule, before: withoutCode(question.before).slice(0, 4000), now: (facts + withoutCode(question.now)).slice(0, 12_000) });
      const verdict = await options.check(owner, input, item, signal);
      if (signal.aborted || closed || options.current() !== owner) return;
      if (options.sensitive(verdict.summary)) throw new Error('Sensitive verdict');
      const hit = store.answer(owner, question, { met: verdict.match, summary: plainText(verdict.summary, 300) ?? 'Условие выполнено.' }, now());
      attempts.delete(key);
      emit(hit ? [hit] : []);
      notify(owner);
    })().catch(() => {
      if (closed || abort.signal.aborted || options.current() !== owner) return;
      // Codex may be busy or offline for a while; a change is not given up at the first silence.
      const tried = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, tried);
      askAgain = now() + 10 * minute;
      if (tried < 3) return;
      attempts.delete(key);
      safely(() => { store.unanswered(owner, question); });
      notify(owner);
    }).finally(() => {
      release?.();
      asking = undefined;
      if (!closed) { safely(ask); schedule(); }
    });
    asking = { id: item.id, abort, work };
  }

  /** After sleep or a sign-in everything is due at once: one reading each, spread over a minute. */
  function catchUp() {
    const owner = options.current();
    if (closed || asleep || !owner) return;
    const time = now(), late = safely(() => store.due(owner, time)) ?? [];
    if (late.length > 4) late.forEach(({ item }, index) => { if (index >= 4) safely(() => { store.postpone(item.id, time + Math.floor(index * minute / late.length)); }); });
    tick();
  }
  function refused(item: ObservationInput | ObservationDefinition): Refused | undefined {
    if (!fitsCard(item.subject)) return 'long';
    // «state» of a list in GitLab or GitHub is no secret of a sign-in, though the redactor takes it for one in an address.
    if (options.sensitive(JSON.stringify(item).replace(/[?&]state=[a-z]+/g, ' '))) return 'secret';
    return item.rule.kind === 'words' && !options.limits().semantic ? 'words' : undefined;
  }
  function checkAlive() { if (closed) throw new Error('Observer closed'); }

  safely(() => { store.restore(now()); });
  catchUp();
  return {
    has: store.has, get: store.get, list: store.list, readings: store.readings,
    /** Why this may not be observed at all, whoever asks. */
    refuses: refused,
    create(owner: string, input: ObservationInput, origin: Pick<ObservationDefinition, 'creator' | 'runId' | 'threadId'>, place: ObservationPlace = {},
      requestId?: string): ObservationView | Refused {
      checkAlive();
      const spec = observationInput.parse(input), { days, maximum } = options.limits(), time = now();
      // An approval interrupted by a crash is repeated under the same identity and finds what it made.
      if (requestId && store.has(owner, requestId)) return store.get(owner, requestId);
      const item = observationDefinition.parse({ ...spec, ...origin, status: 'waiting', createdAt: new Date(time).toISOString(),
        expiresAt: spec.expiresAt ?? new Date(time + days * day).toISOString(), id: requestId ?? randomUUID(), revision: 1 });
      if (Date.parse(item.expiresAt) <= time) return 'late';
      const reason = refused(item);
      if (reason) return reason;
      const made = store.create(owner, item, observationPlace.parse(place), maximum, time);
      if (!made) return 'limit';
      notify(owner);
      tick();
      return made;
    },
    update(owner: string, id: string, input: ObservationPatch): ObservationView | Refused {
      checkAlive();
      const { revision, ...patch } = observationPatch.parse(input);
      const old = store.one(owner, id).item;
      if (old.creator === 'process') return 'stale';
      const next = observationInput.safeParse({ version: 2, subject: old.subject, title: patch.title ?? old.title, rule: patch.rule ?? old.rule,
        everyMinutes: patch.everyMinutes ?? old.everyMinutes, repeat: patch.repeat ?? old.repeat, action: patch.action ?? old.action });
      if (!next.success) throw new Error('Unfit observation');
      if (patch.expiresAt && Date.parse(patch.expiresAt) <= now()) return 'late';
      const reason = refused(next.data);
      if (reason) return reason;
      const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      const updated = store.revise(owner, { id, revision }, defined, now());
      if (!updated) return 'stale';
      drop(id);
      notify(owner);
      tick();
      return updated;
    },
    cancel(owner: string, ref: WatchRef): ObservationView | undefined {
      checkAlive();
      const ended = store.revise(owner, ref, { status: 'cancelled' }, now());
      if (!ended) return undefined;
      drop(ref.id);
      notify(owner);
      schedule();
      return ended;
    },
    /** The queue already made the run terminal: only its own wait is withdrawn. */
    cancelRun(owner: string, id: string, run: string) {
      checkAlive();
      const saved = store.one(owner, id).item;
      if (saved.creator !== 'process' || saved.runId !== run) throw new Error('Outside process scope');
      if (saved.status === 'waiting') this.cancel(owner, saved);
    },
    /** «Проверить сейчас»: one reading at once, whatever the schedule says. */
    async check(owner: string, id: string): Promise<ObservationView> {
      checkAlive();
      const item = store.one(owner, id);
      if (item.item.status === 'waiting') await (active.get(id)?.work ?? start(item));
      return store.get(owner, id);
    },
    /** Reads once for the form and keeps nothing. */
    async probe(target: ReadTarget, signal: AbortSignal): Promise<ObservationProbe> {
      checkAlive();
      const told = ({ reading, restless }: { reading: Reading; restless: boolean }): ObservationProbe => {
        const { kind } = target.subject, holds = target.rule && holdsNow(kind, target.rule, reading);
        return { ok: true, title: reading.title.slice(0, 300), facts: reading.facts, start: reading.text.slice(0, 2000), restless,
          value: target.rule ? numberOf(kind, target.rule, reading) : null, holds: holds ?? null };
      };
      // A request or a task is read by what its rule needs, so another rule is another reading.
      if (trial && target.rule && !['github', 'gitlab', 'jira'].includes(target.subject.kind) && trial.owner === target.owner &&
          now() - trial.at < trialLife && isDeepStrictEqual(trial.subject, target.subject)) return told(trial);
      trial = undefined;
      const first = await options.read(target, signal);
      if (first === 'same') throw new Error('Unexpected answer');
      if ('failed' in first) return { ok: false, reason: first.failed };
      if (options.sensitive([first.title, first.text, JSON.stringify(first.facts)].join('\n'))) return { ok: false, reason: 'check' };
      const { kind } = target.subject;
      let restless = false;
      if (kind === 'page') {
        await pause(1500, signal);
        const second = await options.read(target, signal);
        restless = second !== 'same' && !('failed' in second) && fingerprint(kind, first) !== fingerprint(kind, second);
      }
      signal.throwIfAborted();
      trial = { owner: target.owner, subject: target.subject, reading: first, restless, at: now() };
      return told(trial);
    },
    tick,
    /** The limits changed: a day whose checks had run out may go on. */
    refresh() { askAgain = 0; tick(); },
    session() {
      for (const { abort } of active.values()) abort.abort();
      asking?.abort.abort();
      askAgain = 0;
      trial = undefined;
      catchUp();
    },
    suspend() { asleep = true; clearTimeout(timer); for (const { abort } of active.values()) abort.abort(); asking?.abort.abort(); },
    resume() { asleep = false; catchUp(); },
    async idle() { while (active.size || asking) await Promise.all([...[...active.values()].map(entry => entry.work), asking?.work]); },
    async close() {
      closed = true;
      clearTimeout(timer);
      for (const { abort } of active.values()) abort.abort();
      asking?.abort.abort();
      await Promise.all([...[...active.values()].map(entry => entry.work), asking?.work]);
    },
  };
}
export type Observer = ReturnType<typeof createObserver>;
