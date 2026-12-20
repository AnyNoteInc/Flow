import type { RoutedEvent } from '@flow/shared';

export class RetryLater extends Error {
  constructor(readonly seconds: number) {
    super('Source rate limit');
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('Invalid retry interval');
  }
}
export interface Cursor {
  read(): string | null;
  save(previous: string | null, current: string): void;
}
interface Batch { events: RoutedEvent[]; next: string; more: boolean }
export interface BatchOptions {
  cursor: Cursor;
  minutes: number;
  publish: (event: RoutedEvent) => string | undefined | Promise<string | undefined>;
  validate?: (event: RoutedEvent) => void;
  onError: (reason: unknown) => void;
  checked?: () => void;
  /**
   * S6-17.3a: a company system's page may carry an event that fails validation, such as a title
   * that looks like a secret. With this callback such an event is reported and skipped instead
   * of stopping the poll at that page forever. Recorded sources keep failing the whole page.
   */
  reject?: (event: RoutedEvent) => void;
}
export function batches<C>(options: BatchOptions, pull: (after: string | null, command?: C) => Promise<Batch>) {
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<string[]> | undefined;
  let generation = 0;
  let stopped = false;
  let asleep = false;
  let retryAt = 0;
  let minutes = interval(options.minutes);

  function interval(value: number) {
    if (!Number.isInteger(value) || value < 1 || value > 5) throw new Error('Invalid poll interval');
    return value;
  }
  const current = (epoch: number) => !stopped && !asleep && epoch === generation;
  async function collect(epoch: number, command?: C) {
    const result = new Set<string>();
    const visited = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const cursor = options.cursor.read();
      if (cursor) visited.add(cursor);
      const page = await pull(cursor, i === 0 ? command : undefined);
      if (!current(epoch)) return [];
      // An empty final page may confirm the cursor that we already hold.
      if (visited.has(page.next) && (page.more || cursor !== page.next || page.events.length))
        throw new Error('Stalled cursor');
      const events = options.validate && options.reject ? page.events.filter(event => {
        try { options.validate!(event); return true; } catch { options.reject!(event); return false; }
      }) : page.events;
      if (options.validate && !options.reject) page.events.forEach(options.validate);
      for (const event of events) {
        const receipt = await options.publish(event);
        if (!current(epoch)) return [];
        if (!receipt) throw new Error('Missing event acknowledgement');
        result.add(receipt);
      }
      // All deliveries have durable identities. If this CAS fails, redelivery
      // uses the same event IDs, including for events with no matching rules.
      options.cursor.save(cursor, page.next);
      if (!page.more) { options.checked?.(); return [...result]; }
    }
    throw new Error('Page budget exceeded');
  }
  function poll(command?: C): Promise<string[]> {
    if (stopped || asleep) return Promise.resolve([]);
    if (retryAt > Date.now()) return Promise.reject(new RetryLater(Math.ceil((retryAt - Date.now()) / 1000)));
    if (pending) {
      if (command === undefined) return pending;
      const epoch = generation;
      const again = () => current(epoch) ? poll(command) : [];
      return pending.then(again, again);
    }
    const epoch = generation;
    pending = collect(epoch, command).catch(error => {
      // A sleeping client discards stale data, but the source's rate limit
      // remains binding when the same source resumes.
      if (!stopped && error instanceof RetryLater) retryAt = Math.max(retryAt, Date.now() + error.seconds * 1000);
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  }
  function schedule() {
    clearInterval(timer);
    if (stopped || asleep) return;
    timer = setInterval(() => {
      if (Date.now() >= retryAt) void poll().catch(options.onError);
    }, 60_000 * minutes);
    timer.unref();
  }
  function resume() {
    if (stopped) return;
    const sleeping = asleep;
    asleep = false;
    schedule();
    const epoch = generation;
    const wake = () => current(epoch) ? poll().catch(options.onError) : undefined;
    return sleeping && pending ? pending.then(wake, wake) : wake();
  }
  return {
    poll, resume,
    interval(value: number) { minutes = interval(value); schedule(); },
    suspend() { asleep = true; generation++; clearInterval(timer); },
    async close() { stopped = true; generation++; clearInterval(timer); await pending?.catch(() => {}); },
  };
}
