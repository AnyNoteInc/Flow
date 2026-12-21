import { createHash } from 'node:crypto';
import { replyBody, telegramLimits } from '@flow/integrations';
import {
  companyAreas, type ChannelConnection, type ChannelFailure, type CommAccount, type CommChannel, type CommDetail, type CommOutcome, type CommPost,
  type CommTarget, type ServiceConnection,
} from '@flow/shared';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { ChannelError, type ChannelProcess } from './channel-process';
import { commCalendar } from './comm-calendar';
import { commReading, privateFields } from './comm-common';
import { analyzeLive, liveRule, rewriteLive } from './comm-live';
import { commTriage, type CommJobs, type CommSession } from './comm-triage';
import type { CommunicationRuns } from './comm-workflow';
import type { Handlers } from './gateway';
import type { MessageRouting } from './message-routing';

type Store = ReturnType<Storage['comms']>;
export type ChannelProcesses = Record<ChannelConnection['kind'], ChannelProcess>;
interface Options {
  db: Storage; auth: CommSession; redactor: Redactor; logs: Pick<SessionLogger, 'log'>; jobs: CommJobs;
  processes: ChannelProcesses;
  changed: () => void;
  statusChanged?: () => void;
  reschedule?: () => void;
  accessChanged?: () => void;
  messages?: MessageRouting;
  workflow?: CommunicationRuns;
  pollMs?: number;
  /** When to look for a reply whose delivery is not confirmed: Exchange files it a moment after sending. */
  lookupMs?: readonly number[];
  /** How long to gather new messages of a messenger before reading them. */
  gatherMs?: number;
}
const channels = { exchange: 'mail', telegram: 'telegram' } as const satisfies Record<ChannelConnection['kind'], CommChannel>;
const hidden = 'Нужна ручная проверка. В сообщении есть данные, похожие на секрет. Откройте его в исходной программе.';

/**
 * «Связь» outside the test profile (S6-17.5). Mail and Telegram come from the saved company connections,
 * each through its own process; the person turns a channel on, Codex sorts and drafts, and a reply leaves only
 * after an approval in the Inbox. Delivery is asynchronous: the durable outbox of S4 decides what
 * may be sent, and a lost answer is looked for, never sent again.
 */
export function companyComms({ db, auth, redactor, logs, jobs, processes, changed, statusChanged, reschedule, accessChanged, messages, workflow,
  pollMs = 60_000, lookupMs = [3000, 15_000, 60_000], gatherMs = 1500 }: Options) {
  let closed = false;
  let sleeping = false;
  let epoch = 0;
  const failures = new Map<CommChannel, ChannelFailure | 'offline'>();
  const reading = new Map<CommChannel, { turn: number; work: Promise<void> }>();
  const timers = new Map<CommChannel, NodeJS.Timeout>();
  const sending = new Map<string, Promise<void>>();
  const waiting = new Set<() => void>();
  const previews = new Map<string, AbortController>();

  function connections() {
    return db.companyConnections.list().flatMap(({ connection }) => connection.kind in channels ? [connection as ChannelConnection] : []);
  }
  const linkOf = (connection: ChannelConnection) => ({ channel: channels[connection.kind], connection: connection.name });
  const byChannel = (channel: CommChannel) => connections().find(item => channels[item.kind] === channel);
  /** The saved connection a conversation belongs to: the same name, and the same mailbox or a chosen chat. */
  function connectionOf(target: CommTarget) {
    const connection = byChannel(target.channel);
    if (connection?.name !== target.connection) return;
    // A chat the person no longer chose is closed like a disabled channel.
    if (connection.kind === 'telegram') return target.channel === 'telegram' && connection.chats.includes(target.chat) ? connection : undefined;
    return target.channel === 'mail' && target.mailbox === connection.mailbox ? connection : undefined;
  }
  const active = () => !closed && !sleeping && !!auth.owner() && !!auth.sessionId() && db.runs.mode === 'live';
  function user(generation: number) {
    const owner = auth.owner(generation);
    if (!owner || !active()) throw new Error('Inactive session');
    return owner;
  }
  const allowed = (store: Store, target: CommTarget) => !!connectionOf(target) && store.access(target).enabled;
  function connected(channel: CommChannel) {
    const owner = auth.owner(), connection = byChannel(channel);
    return active() && !!owner && !!connection && db.comms(owner).access(linkOf(connection)).enabled;
  }
  const calendar = (store: Store) => commCalendar(store, target => allowed(store, target));
  const triage = commTriage(db, auth, jobs, redactor, target => connected(target.channel) && !!connectionOf(target), changed, {
    rule: liveRule, analyze: (item, rules, signal) => analyzeLive(item, jobs.agent, redactor, rules, signal),
  });

  function detach(store: Store, link: ReturnType<typeof linkOf>) {
    const access = store.access(link);
    store.forget(link);
    if (access.enabled) store.configure({ ...access, enabled: false, allowReply: false });
  }

  // ---- Reading -------------------------------------------------------------------------------
  function clean(post: CommPost): CommPost {
    return privateFields(redactor, post.text) ? { ...post, kind: 'manual', text: hidden } : post;
  }
  async function pull(channel: CommChannel) {
    const owner = auth.owner(), session = auth.sessionId(), connection = byChannel(channel), turn = epoch;
    if (!active() || !owner || !connection) throw new Error('Inactive channel');
    const store = db.comms(owner), link = linkOf(connection), access = store.access(link);
    if (!access.enabled) throw new Error('Disabled channel');
    const document = JSON.stringify(connection), tag = identityOf(connection);
    // Everything that was true when the page was asked for must still hold when it is stored.
    const current = () => turn === epoch && active() && owner === auth.owner() && session === auth.sessionId() &&
      store.access(link).revision === access.revision && JSON.stringify(byChannel(channel)) === document;
    let fresh = 0;
    // A long absence is read in several passes: the next poll goes on from the stored position.
    for (let page = 0; page < 40; page++) {
      const stored = store.position(link);
      if (stored !== null && !stored.startsWith(tag)) {
        // The name now belongs to another mailbox: access was given to the previous one.
        detach(store, link);
        accessChanged?.(); changed();
        throw new Error('Another account');
      }
      const { next, more, posts } = await processes[connection.kind].read(connection, stored && stored.slice(tag.length)).catch((error: unknown) => {
        // Another person's Telegram behind the same connection: access was given to the previous one.
        if (error instanceof ChannelError && error.reason === 'account' && current()) { detach(store, link); accessChanged?.(); changed(); }
        throw error;
      });
      if (!current()) throw new Error('Expired access');
      const ready = posts.map(clean).filter(post => connectionOf(post.target) && !privateFields(redactor, post));
      const { touched, skipped } = store.append(link, { after: stored, next: tag + next, posts: ready }, Date.now(), messages?.select);
      fresh += touched.length;
      const lost = skipped + posts.length - ready.length;
      if (lost) logs.log('warn', 'message.rejected', 'Сообщения не прошли проверку и пропущены', { source: 'connectors', data: { channel, count: lost } });
      if (!more) break;
    }
    store.synced(link, access.revision);
    if (failures.delete(channel)) logs.log('info', 'channel.restored', 'Канал снова доступен', { source: 'connectors', data: { channel } });
    messages?.flush(); workflow?.reconcile();
    if (fresh) { changed(); triage.kick(); reschedule?.(); }
  }
  function sync(channel: CommChannel): Promise<void> {
    const running = reading.get(channel);
    const turn = epoch;
    // A pass started under an earlier permission ends without storing anything: read again after it.
    if (running) return running.turn === turn ? running.work : running.work.catch(() => undefined).then((): Promise<void> => sync(channel));
    clearTimeout(timers.get(channel));
    timers.delete(channel);
    let delay = pollMs;
    const work = pull(channel).catch((error: unknown) => {
      if (turn === epoch && active()) {
        const known = error instanceof ChannelError ? error : undefined;
        if (known?.retryAfterSeconds) delay = Math.max(pollMs, known.retryAfterSeconds * 1000);
        const reason = known?.reason ?? 'offline';
        if (failures.get(channel) !== reason) logs.log('warn', 'channel.failed', 'Канал не читается. Повторим с последней сохранённой позиции.',
          { source: 'connectors', data: { channel, reason } });
        failures.set(channel, reason);
      }
      throw error;
    }).finally(() => {
      reading.delete(channel);
      if (turn === epoch && connected(channel)) schedule(channel, delay);
      if (!closed) statusChanged?.();
    });
    reading.set(channel, { turn, work });
    statusChanged?.();
    return work;
  }
  function schedule(channel: CommChannel, delay: number) {
    clearTimeout(timers.get(channel));
    const timer = setTimeout(() => { timers.delete(channel); if (connected(channel)) sync(channel).catch(() => undefined); }, delay);
    timer.unref();
    timers.set(channel, timer);
  }

  /** An edit or a deletion of a message already read. The position stays where it is. */
  function revise(connection: ChannelConnection, post: CommPost) {
    const channel = channels[connection.kind], owner = auth.owner(), saved = byChannel(channel);
    if (!connected(channel) || !owner || JSON.stringify(saved) !== JSON.stringify(connection) || !connectionOf(post.target)) return;
    const store = db.comms(owner), link = linkOf(connection), stored = store.position(link);
    const ready = clean(post);
    if (!stored?.startsWith(identityOf(connection)) || privateFields(redactor, ready)) return;
    const { touched } = store.append(link, { after: stored, next: stored, posts: [ready] }, Date.now(), messages?.select);
    messages?.flush(); workflow?.reconcile();
    if (touched.length) { changed(); triage.kick(); reschedule?.(); }
  }
  /** Something new in a chosen chat: read it in a moment, together with what comes right after it. */
  const gathering = new Map<CommChannel, NodeJS.Timeout>();
  for (const process of Object.values(processes)) process.listen({
    changed(connection) {
      const channel = channels[connection.kind];
      if (closed || gathering.has(channel) || !connected(channel)) return;
      const timer = setTimeout(() => {
        gathering.delete(channel);
        // A pass that is already running may have passed this chat: read once more after it.
        void (reading.get(channel)?.work ?? Promise.resolve()).catch(() => undefined).then(() => { if (connected(channel)) sync(channel).catch(() => undefined); });
      }, gatherMs);
      timer.unref();
      gathering.set(channel, timer);
    },
    revised(connection, post) {
      try { revise(connection, post); } catch { logs.log('warn', 'message.rejected', 'Сообщения не прошли проверку и пропущены', { source: 'connectors', data: { channel: channels[connection.kind], count: 1 } }); }
    },
  });

  // ---- Delivery ------------------------------------------------------------------------------
  const pause = (ms: number) => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    waiting.add(done);
  });
  async function deliver(owner: string, operation: string) {
    const store = db.comms(owner);
    for (let attempt = 0; ; attempt++) {
      // A pending reply whose permission or conversation changed goes back to the person here.
      const next = store.outbox.claim(operation, job => active() && owner === auth.owner() && allowed(store, job.target) && !privateFields(redactor, job),
        Date.now(), telegramLimits, (_, item) => !workflow || workflow.valid(item));
      if (!next) return changed();
      const connection = connectionOf(next.job.target)!;
      let outcome: CommOutcome = await processes[connection.kind].send(connection, next.job, next.action === 'deliver').catch(() => 'unknown' as const);
      // Quitting: the reply stays «sending», and the next start looks for it.
      if (closed) return;
      // Exchange was busy or out of reach before anything was sent: the person may approve again.
      if (typeof outcome === 'object' && 'retryAt' in outcome && next.job.target.channel === 'mail') outcome = next.action === 'deliver' ? 'failed' : 'unknown';
      let result: CommDetail;
      try { result = store.outbox.settle(operation, outcome, Date.now(), next.action); }
      catch { result = store.outbox.settle(operation, 'unknown', Date.now(), next.action); }
      workflow?.decided(result);
      workflow?.reconcile();
      store.expireSteps();
      changed();
      if (result.status !== 'unknown' || attempt >= lookupMs.length) return;
      await pause(lookupMs[attempt]!);
      if (!active() || owner !== auth.owner()) return;
    }
  }
  function dispatch(owner: string, operation: string) {
    const running = sending.get(operation);
    if (running) return running;
    const work = deliver(owner, operation).catch(() => {
      if (!closed) logs.log('error', 'message.delivery.failed', 'Не удалось записать итог отправки. Он будет проверен при следующем запуске.', { source: 'connectors' });
    }).finally(() => sending.delete(operation));
    sending.set(operation, work);
    return work;
  }
  function recover() {
    const owner = auth.owner();
    if (!owner || !active()) return;
    const store = db.comms(owner);
    if (store.expireSteps()) changed();
    for (const operation of store.outbox.pending()) void dispatch(owner, operation);
  }

  // ---- Lifecycle -----------------------------------------------------------------------------
  function resume() {
    if (!active()) return;
    triage.resume(); recover(); messages?.flush();
    for (const channel of new Set(Object.values(channels))) if (connected(channel) && !timers.has(channel)) sync(channel).catch(() => undefined);
  }
  function abortPreviews() { for (const pending of previews.values()) pending.abort(); }
  function revoke() {
    epoch++;
    failures.clear();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const timer of gathering.values()) clearTimeout(timer);
    gathering.clear();
    abortPreviews();
    triage.pause();
  }
  function tick(now: number) {
    const owner = auth.owner();
    if (!owner || !active()) return;
    const result = calendar(db.comms(owner)).tick(now);
    if (result.changed) changed();
    return result.next;
  }
  function grants() {
    const owner = auth.owner();
    if (!owner || !active()) return [];
    const store = db.comms(owner);
    return connections().flatMap(connection => {
      const access = store.access(linkOf(connection));
      return access.enabled ? [{ ...access, owner }] : [];
    });
  }
  /** A saved, changed or removed connection of this kind. Another mailbox starts its history over. */
  function connectionChanged(before?: ServiceConnection, after?: ServiceConnection) {
    const kind = (before ?? after)?.kind;
    if (!kind || !(kind in channels)) return;
    const previous = before as ChannelConnection | undefined;
    revoke();
    processes[kind as ChannelConnection['kind']].stop();
    const owner = auth.owner();
    // Access was given to that mailbox, not to whatever takes its name.
    if (previous && owner && identityOf(previous) !== (after && identityOf(after as ChannelConnection))) detach(db.comms(owner), linkOf(previous));
    accessChanged?.();
    resume();
    changed();
  }
  /** The account of a messenger signed in, or left: its conversations are not kept for the next one. */
  function sessionChanged(connection: ChannelConnection, state: 'ready' | 'left') {
    const owner = auth.owner();
    revoke();
    if (state === 'left' && owner) detach(db.comms(owner), linkOf(connection));
    accessChanged?.();
    resume();
    changed();
  }
  async function preview<T>(ref: { generation: number; id: string; digest: string; version: number }, work: (item: CommDetail, signal: AbortSignal) => Promise<T>) {
    const owner = user(ref.generation), session = auth.sessionId(), store = db.comms(owner), item = store.get(ref.id);
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && active() && session === auth.sessionId() && owner === auth.owner(ref.generation) &&
      allowed(store, item.target) && store.get(ref.id).digest === ref.digest;
    if (item.version !== ref.version || !current() || privateFields(redactor, item) || previews.has(ref.id)) throw new Error('Stale preview');
    const release = jobs.reserve();
    if (!release) throw new Error('No slot');
    previews.set(ref.id, controller);
    try {
      const result = await work(item, controller.signal);
      if (!current() || privateFields(redactor, result)) throw new Error('Reference expired');
      return result;
    } finally { previews.delete(ref.id); release(); }
  }

  const handlers: Handlers = {
    ...commReading({ db, redactor, user, allowed, grants, calendar,
      rulesChanged() { triage.pause(); triage.resume(); reschedule?.(); changed(); } }),
    'comms.areas': () => companyAreas(connections()),
    'comms.candidates': ({ generation }) => { user(generation); return []; },
    'comms.rewrite': input => preview(input, (item, signal) => rewriteLive(item, input.style, jobs.agent, redactor, signal)),
    'comms.accounts': ({ generation }) => {
      const store = db.comms(user(generation));
      return connections().map((connection): CommAccount => {
        const link = linkOf(connection), access = store.access(link), failure = access.enabled ? failures.get(link.channel) : undefined;
        return { ...access, purpose: 'personal', scope: scopeOf(connection), lastSync: store.lastSync(link), imported: false,
          state: !access.enabled ? 'off' : reading.has(link.channel) ? 'syncing' : failure ? 'unavailable' : 'ready',
          ...(failure && !reading.has(link.channel) && { issue: 'source' as const, ...(failure !== 'offline' && { reason: failure }) }) };
      });
    },
    'comms.configure': ({ generation, access }) => {
      const store = db.comms(user(generation)), connection = byChannel(access.channel);
      if (connection?.name !== access.connection) throw new Error('Unknown connection');
      store.configure(access);
      revoke();
      accessChanged?.();
      resume();
      changed();
      return null;
    },
    'comms.refresh': async ({ generation, channel }) => {
      user(generation);
      if (!connected(channel)) throw new Error('Inactive channel');
      await sync(channel);
      return null;
    },
    'comms.get': ({ generation, id }) => {
      const store = db.comms(user(generation)), item = store.get(id);
      if (!allowed(store, item.target) || privateFields(redactor, item)) throw new Error('Access denied');
      const retryAt = store.outbox.wait(item.target, telegramLimits);
      return { ...item, ...(retryAt && { retryAt }) };
    },
    'inbox.decideMessage': ({ generation, input }) => {
      const owner = user(generation), store = db.comms(owner), current = store.get(input.id);
      if (privateFields(redactor, current) || input.decision === 'edit' && redactor.containsSecret(input.text)) throw new Error('Private content');
      if (input.decision === 'check') {
        if (current.status !== 'unknown' || current.digest !== input.digest || current.version !== input.version || !current.operation ||
            !allowed(store, current.target)) throw new Error('Stale operation');
        void dispatch(owner, current.operation);
        return null;
      }
      if (workflow && !workflow.valid(current)) throw new Error('Expired workflow step');
      if (current.channel === 'mail' && (input.decision === 'edit' || input.decision === 'approve') &&
          !replyBody(input.decision === 'edit' ? input.text : current.draft ?? '')) throw new Error('Unexpected header');
      const next = store.decide(input, target => allowed(store, target), Date.now(), telegramLimits);
      if (input.decision === 'approve' && next.operation) void dispatch(owner, next.operation);
      else if (input.decision === 'reject') workflow?.decided(next);
      if (input.decision === 'later' || input.decision === 'resume') reschedule?.();
      changed();
      return null;
    },
  };
  return { handlers, grants, revoke, resume, connected, abortPreviews, tick, kick: triage.kick, connectionChanged, sessionChanged,
    suspend() { sleeping = true; revoke(); },
    wake() { sleeping = false; resume(); },
    async close() {
      closed = true;
      revoke();
      for (const done of [...waiting]) done();
      for (const process of Object.values(processes)) process.close();
      await Promise.all([triage.close(), ...sending.values(), ...[...reading.values()].map(({ work }) => work.catch(() => undefined))]);
    } };
}
function scopeOf(connection: ChannelConnection) {
  if (connection.kind === 'telegram') {
    const names = connection.chats.flatMap(chat => connection.titles?.[chat] ?? []);
    if (names.length && names.length === connection.chats.length && names.length <= 3) return names.map(name => name.slice(0, 60));
    return [connection.chats.length ? 'Выбрано чатов: ' + connection.chats.length : 'Чаты ещё не выбраны'];
  }
  return ['Входящие ' + connection.mailbox];
}
/** Whose messages these are: another mailbox or server is another history. The stored position starts with it. */
function identityOf(connection: ChannelConnection) {
  // The account of Telegram is named in the position itself: only TDLib knows it.
  const identity = [connection.kind, connection.name, ...(connection.kind === 'exchange' ? [connection.ews, connection.mailbox] : [])];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16) + ' ';
}
export type CompanyComms = ReturnType<typeof companyComms>;
