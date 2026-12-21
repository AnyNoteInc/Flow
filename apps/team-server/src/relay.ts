import { randomUUID } from 'node:crypto';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { Cron } from 'croner';
import type { TeamStore } from '@flow/db';
import { plainInstruction, relayPage, scheduleTrigger, teamProtocolVersion, type RelayEvent, type RoutedEvent,
  type WorkflowDocument } from '@flow/shared';
import { StepError } from './runs.js';
import type { TeamLogger } from './server.js';

/** One HTTPS exchange with the relay: the status and the parsed JSON body, or a thrown network error. */
export type RelaySend = (path: 'v1/pull' | 'v1/ack', body: unknown, timeoutMs: number, signal?: AbortSignal) => Promise<{ status: number; data: unknown }>;
// A page holds at most 100 normalized events of a few kilobytes each.
const maxBody = 4 * 1024 * 1024;

/** The relay as the core reaches it: its own authority, the team-core token, bounded answers. */
export function relayTransport(options: { origin: string; token: string; ca?: Buffer }): RelaySend {
  return (path, body, timeoutMs, signal) => new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const deadline = AbortSignal.timeout(timeoutMs);
    const settings: RequestOptions = {
      method: 'POST', agent: false, timeout: timeoutMs, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(options.ca ? { ca: options.ca } : {}),
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)),
        authorization: 'Bearer ' + options.token, accept: 'application/json' },
    };
    const req = httpsRequest(new URL(path, options.origin + '/'), settings, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBody) { req.destroy(new Error('Relay answer too large')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status !== 200) { resolve({ status, data: null }); return; }
        try { resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }); } catch { reject(new Error('Relay answer is not JSON')); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Relay timeout')));
    req.end(text);
  });
}

export interface RelayClient {
  /** A page for the consumer, or the relay's refusal as an HTTP status. */
  pull(consumer: string, after: number, limit: number, waitSeconds: number, signal?: AbortSignal):
    Promise<{ status: 200; page: ReturnType<typeof relayPage.parse> } | { status: number }>;
  ack(consumer: string, through: number, signal?: AbortSignal): Promise<{ status: number }>;
}
export function relayClient(send: RelaySend): RelayClient {
  return {
    async pull(consumer, after, limit, waitSeconds, signal) {
      const answer = await send('v1/pull', { protocol: teamProtocolVersion, consumer, after, limit, waitSeconds }, (waitSeconds + 10) * 1000, signal);
      if (answer.status !== 200) return { status: answer.status };
      return { status: 200, page: relayPage.parse(answer.data) };
    },
    async ack(consumer, through, signal) {
      const answer = await send('v1/ack', { protocol: teamProtocolVersion, consumer, through }, 10_000, signal);
      return { status: answer.status };
    },
  };
}

/**
 * What the agent reads about the event: one line of plain text, never a link or the raw payload.
 * The title comes from outside (anyone with a Sentry DSN): the agent gets it as data on its own
 * line after the step, and the agent host tells the thread that this line is not an instruction.
 */
export function eventSummary(event: RoutedEvent) {
  const base = [event.source, event.eventType, event.project].join(' · ');
  const full = base + ' · ' + event.title.replace(/\s+/g, ' ').trim();
  return plainInstruction.safeParse(full).success && full.length <= 600 ? full : base;
}
function matches(graph: WorkflowDocument, event: RoutedEvent) {
  return graph.trigger.kind === 'event' && graph.trigger.source === event.source && graph.trigger.event === event.eventType &&
    graph.project === event.project && !event.change?.baseline;
}

const day = 86_400_000;
// Without catch-up a slot missed by more than this is skipped; the tick runs every 30 s.
const lateMs = 90_000;
/** The latest slot of the schedule in (since, now], or undefined. */
export function dueSlot(trigger: unknown, since: number, now: number) {
  const parsed = scheduleTrigger.parse(trigger);
  const expression = new Cron(parsed.cron, { timezone: parsed.timeZone, paused: true });
  try {
    let found: Date | undefined;
    let date = expression.nextRun(new Date(since));
    for (let i = 0; date && date.getTime() <= now && i < 1500; i++) {
      if (date.getTime() > since) found = date;
      date = expression.nextRun(date);
    }
    return found;
  } finally { expression.stop(); }
}

/**
 * Starts of team workflows without a desktop (S5-15): relay events for event triggers and slots
 * of schedule triggers. Each start has a key in team.db; a key whose run reached n8n never starts
 * again, so a page pulled twice or a tick repeated after a restart runs nothing twice. The relay
 * cursor is acknowledged only after every event of the page was started or skipped for good.
 */
export function teamTriggers(options: { store: TeamStore; logger: TeamLogger; relay?: RelayClient;
  dispatch: (workflowId: string, start: { runId: string; input?: string }) => Promise<unknown>;
  now?: () => number; wait?: (ms: number, signal: AbortSignal) => Promise<void> }) {
  const { store, logger } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms, signal) => new Promise<void>(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  }));

  // A publication that no longer reads (a schema tightened by an update) is skipped, never the whole loop.
  const unreadable = new Set<string>();
  function applied() {
    return store.publications().flatMap(id => {
      try {
        const publication = store.publication(id);
        if (!publication || publication.action !== 'publish' || publication.stage !== 'applied' || !publication.engineId) return [];
        return [{ id, graph: publication.version.graph, appliedAt: store.appliedAt(id) ?? now() }];
      } catch {
        if (!unreadable.has(id)) logger.log('warn', 'team.trigger.unreadable', 'Процесс команды не прочитан: запуски по нему пропущены',
          { source: 'team-server', data: { workflow: id } });
        unreadable.add(id);
        return [];
      }
    });
  }
  // A start that keeps failing (n8n refuses, a broken copy) gives up after a few tries, so one
  // process cannot hold the relay page, and with it every other process, until retention ends.
  const attempts = new Map<string, number>();
  const maxAttempts = 5;
  /** retry: the start may succeed later and the page stays unacknowledged. */
  async function start(key: string, workflowId: string, input?: string): Promise<'started' | 'done' | 'retry'> {
    try {
      if (store.triggered(key)) return 'done';
      const runId = randomUUID();
      store.recordTrigger(key, workflowId, runId);
      await options.dispatch(workflowId, { runId, ...(input ? { input } : {}) });
      attempts.delete(key);
      return 'started';
    } catch (error) {
      // The copy went away or is inactive: this start will never succeed.
      if (error instanceof StepError && (error.status === 404 || error.status === 409)) return 'done';
      const tried = (attempts.get(key) ?? 0) + 1;
      if (tried < maxAttempts) { attempts.set(key, tried); return 'retry'; }
      attempts.delete(key);
      logger.log('warn', 'team.trigger.dropped', 'Запуск процесса не удался после нескольких попыток и пропущен',
        { source: 'team-server', data: { workflow: workflowId, attempts: tried } });
      return 'done';
    }
  }

  async function route(item: RelayEvent) {
    let done = true;
    for (const workflow of applied()) {
      if (!matches(workflow.graph, item.event)) continue;
      const result = await start('relay:' + item.id + ':' + workflow.id, workflow.id, eventSummary(item.event));
      if (result === 'started') logger.log('info', 'team.trigger.event', 'Событие relay запустило процесс на сервере', { source: 'team-server',
        data: { workflow: workflow.id, sequence: item.sequence, source: item.event.source } });
      done &&= result !== 'retry';
    }
    return done;
  }

  async function events(signal: AbortSignal) {
    const relay = options.relay!;
    let after = 0;
    let delay = 2_000;
    let reported = false;
    const backoff = async () => { await wait(delay, signal); delay = Math.min(delay * 2, 60_000); };
    while (!signal.aborted) {
      try { await pass(); } catch {
        // An unexpected failure (the database, a bug) is logged and retried; the loop never ends silently.
        logger.log('error', 'team.trigger.failed', 'Запуск по событиям relay прерван, повторим', { source: 'team-server' });
        await backoff();
      }
    }
    async function pass() {
      let answer: Awaited<ReturnType<RelayClient['pull']>>;
      try { answer = await relay.pull('team-core', after, 50, 25, signal); } catch { answer = { status: 0 }; }
      if (signal.aborted) return;
      if (!('page' in answer)) {
        if (answer.status === 409) after = 0;
        if (!reported) logger.log('warn', 'team.relay.unavailable', 'Relay недоступен. Повторим позже.', { source: 'team-server', data: { status: answer.status } });
        reported = true;
        await backoff();
        return;
      }
      if (reported) logger.log('info', 'team.relay.online', 'Relay снова отвечает', { source: 'team-server' });
      reported = false;
      const { page } = answer;
      if (page.gap) logger.log('warn', 'team.relay.gap', 'Часть событий relay удалена по сроку хранения до получения', { source: 'team-server' });
      let through = 0;
      let failed = false;
      for (const item of page.events) {
        if (!await route(item)) { failed = true; break; }
        through = item.sequence;
      }
      if (through) {
        after = through;
        try { await relay.ack('team-core', through, signal); } catch { /* the page comes again and its keys are already started */ }
      } else if (!page.events.length) after = page.next;
      if (failed) await backoff(); else delay = 2_000;
    }
  }

  /** Fires the latest due slot of each schedule once; a missed slot is caught up only with catchUp. */
  async function tick() {
    const time = now();
    for (const workflow of applied()) {
      const trigger = workflow.graph.trigger;
      if (trigger.kind !== 'schedule') continue;
      let slot: Date | undefined;
      try { slot = dueSlot(trigger, Math.max(workflow.appliedAt, time - (trigger.catchUp ? day : lateMs)), time); } catch { continue; }
      if (!slot) continue;
      const key = 'schedule:' + workflow.id + ':' + slot.toISOString();
      // The slot is in the key and the log; the agent reads a fixed line, so a recorded thread answers it.
      if (await start(key, workflow.id, 'Запуск по расписанию') === 'started')
        logger.log('info', 'team.trigger.schedule', 'Расписание запустило процесс на сервере', { source: 'team-server',
          data: { workflow: workflow.id, slot: slot.toISOString() } });
    }
  }

  let controller: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<void> | undefined;
  let pulling: Promise<void> | undefined;
  const schedule = () => { if (!ticking) ticking = tick().catch(() => undefined).finally(() => { ticking = undefined; }); };
  return {
    tick,
    route,
    start() {
      controller = new AbortController();
      if (options.relay) pulling = events(controller.signal).catch(() => {
        logger.log('error', 'team.trigger.stopped', 'Запуск по событиям relay остановлен', { source: 'team-server' });
      });
      schedule();
      timer = setInterval(schedule, 30_000);
      timer.unref();
    },
    async close() {
      controller?.abort();
      clearInterval(timer);
      // The pull is cancelled with the signal; a start already sent finishes before the store closes.
      await Promise.all([ticking, pulling]);
    },
  };
}
export type TeamTriggers = ReturnType<typeof teamTriggers>;
