import { randomUUID } from 'node:crypto';
import type { SessionLogger } from '@flow/logging';
import { relayConsumer, relayEndpoint, relayToken, type RelayTarget, type RelayWorkerRequest, type RelayWorkerResponse, type RoutedEvent } from '@flow/shared';

type Target = Omit<RelayTarget, 'token'> & { token: string };
/** Pull and acknowledge for one subscription; undefined when the worker is unavailable. */
export interface RelayFeed {
  pull(after: number, limit: number, waitSeconds: number): Promise<RelayWorkerResponse | undefined>;
  ack(through: number): Promise<RelayWorkerResponse | undefined>;
}
interface Options {
  /** The current relay subscription with the token already read from the keychain, or none. */
  target?: () => Promise<Target | undefined>;
  /** Sends one request through the connectors process; undefined when the worker is unavailable. */
  transport?: (request: RelayWorkerRequest) => Promise<RelayWorkerResponse | undefined>;
  /** Instead of target and transport: a subscription the team core brokers for this device (S5-15). */
  feed?: () => Promise<RelayFeed | undefined>;
  validate: (event: RoutedEvent) => void;
  /** Durable and idempotent: the routing store deduplicates by event key in one transaction. */
  accept: (event: RoutedEvent) => unknown;
  logs: Pick<SessionLogger, 'log'>;
  status: (online: boolean) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const pageSize = 50;
const minimumCycle = 1_000;
// TODO(open-question-8): the connectors process reaches only loopback until the team server
// address is known. Any other origin is a configuration error here, not a worker restart.
const reachable = (endpoint: string) => endpoint.startsWith('http://127.0.0.1:');
function usable(target: Target) {
  return relayEndpoint.safeParse(target.endpoint).success && reachable(target.endpoint) &&
    relayConsumer.safeParse(target.consumer).success && relayToken.safeParse(target.token).success;
}
const longPoll = 25;
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

// Relay delivers at least once. Each event is routed before the cursor is acknowledged,
// and routing deduplicates, so a crash between the two never routes an event twice.
export function relaySource(options: Options) {
  const wait = options.wait ?? pause;
  let controller: AbortController | undefined;
  let online: boolean | undefined;
  function report(value: boolean) {
    if (online !== value) { online = value; options.status(value); }
  }

  /** The subscription to pull from now: none is idle, a misconfigured one is reported once. */
  async function connect(): Promise<RelayFeed | 'idle' | 'invalid'> {
    if (options.feed) return await options.feed().catch(() => undefined) ?? 'idle';
    const target = await options.target?.().catch(() => undefined);
    if (!target || !options.transport) return 'idle';
    if (!usable(target)) return 'invalid';
    const send = options.transport;
    const base = { endpoint: target.endpoint, consumer: target.consumer, token: target.token };
    return {
      pull: (after, limit, waitSeconds) => send({ type: 'relay.pull', id: randomUUID(), ...base, after, limit, waitSeconds }),
      ack: through => send({ type: 'relay.ack', id: randomUUID(), ...base, through }),
    };
  }

  async function loop(signal: AbortSignal) {
    // The server keeps the acknowledged cursor; a fresh loop starts from there.
    let after = 0;
    let delay = 2_000;
    const backoff = async (max = 60_000) => { await wait(delay, signal); delay = Math.min(delay * 2, max); };
    while (!signal.aborted) {
      const feed = await connect();
      if (signal.aborted) return;
      // No subscription is not an outage: the source simply stays idle.
      if (feed === 'idle') return;
      if (feed === 'invalid') {
        options.logs.log('warn', 'relay.target.invalid', 'Подписка на relay настроена неверно', { source: 'connectors' });
        report(false);
        return;
      }
      const started = Date.now();
      const answer = await feed.pull(after, pageSize, longPoll);
      if (signal.aborted) return;
      if (!answer || answer.type !== 'relay.page') {
        report(false);
        const reason = answer?.type === 'relay.error' ? answer.reason : 'unreachable';
        if (reason === 'cursor') after = 0;
        options.logs.log('warn', 'relay.pull.failed', 'Relay недоступен. Повторим позже.', { source: 'connectors', data: { reason } });
        await backoff(reason === 'unauthorized' ? 300_000 : 60_000);
        continue;
      }
      report(true);
      delay = 2_000;
      const { page } = answer;
      if (page.gap) options.logs.log('warn', 'relay.gap', 'Часть событий relay удалена по сроку хранения до получения.', { source: 'connectors' });
      let through = 0;
      let failed = false;
      for (const item of page.events) {
        try { options.validate(item.event); } catch {
          // An unsafe event never becomes safe: skip it so it cannot block the queue.
          options.logs.log('warn', 'relay.event.rejected', 'Событие relay отклонено проверкой', { source: 'connectors', data: { sequence: item.sequence } });
          through = item.sequence;
          continue;
        }
        try { options.accept(item.event); } catch { failed = true; break; }
        through = item.sequence;
      }
      if (through) {
        after = through;
        const acked = await feed.ack(through);
        if (signal.aborted) return;
        // An unacknowledged page is pulled again after a restart and deduplicated by routing.
        if (acked?.type !== 'relay.acked') options.logs.log('warn', 'relay.ack.failed', 'Не удалось подтвердить события relay', { source: 'connectors' });
      } else if (!page.events.length) after = page.next;
      if (failed) await backoff();
      // A relay that answers an empty long poll at once must not make the loop spin.
      else if (!page.events.length && Date.now() - started < minimumCycle) await wait(minimumCycle, signal);
    }
  }

  // A pull already sent cannot be cancelled across processes. The old loop checks its
  // signal after every await and drops a stale answer, so stopping never waits for it.
  function start() {
    if (controller && !controller.signal.aborted) return;
    const current = new AbortController();
    controller = current;
    void loop(current.signal).catch(() => report(false)).finally(() => { if (controller === current) controller = undefined; });
  }
  function stop() {
    controller?.abort();
    controller = undefined;
  }
  return {
    /** Starts again after the subscription changed. */
    restart() { stop(); online = undefined; start(); },
    start,
    suspend: stop,
    resume: start,
    close: stop,
    running: () => !!controller,
  };
}
