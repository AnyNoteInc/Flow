import { createHash } from 'node:crypto';
import { routedEvent, sentryCursor, sentryIssue, sentryPage,
  type RoutedEvent, type SentryIssue, type SentryPage } from '@flow/shared';

export type SentryReader = (after: string | null, inject: boolean) => Promise<unknown>;
interface Cursor {
  read(): string | null;
  save(previous: string | null, current: string): void;
}

// The prototype uses only the recorded transport. The cursor is opaque outside that transport.
export function sentryClient(reader: SentryReader) {
  return async (after: string | null, inject = false): Promise<SentryPage> => {
    const cursor = sentryCursor.nullable().parse(after);
    const page = sentryPage.parse(await reader(cursor, inject));
    if (page.more && page.next === cursor) throw new Error('Stalled Sentry cursor');
    return page;
  };
}

export function normalizeIssue(input: SentryIssue): RoutedEvent {
  const issue = sentryIssue.parse(input);
  if (Date.parse(issue.lastSeen) < Date.parse(issue.firstSeen)) throw new Error('Invalid issue timestamps');
  const fingerprint = createHash('sha256').update(JSON.stringify([issue.fingerprint?.length ? issue.fingerprint : [issue.title], issue.level, issue.status])).digest('hex');
  // Use the event's first-seen day rather than poll time. A replay after sleep or
  // a crash will hit the same unique key, even if the local date changed.
  const window = Math.floor(Date.parse(issue.firstSeen) / 86_400_000);
  return routedEvent.parse({
    eventType: issue.status === 'unresolved' ? 'issue.created' : 'issue.updated', externalId: issue.id, fingerprint,
    level: issue.level, state: issue.status,
    source: 'sentry', project: issue.project.slug, key: issue.id + ':' + fingerprint + ':' + window,
    time: issue.lastSeen, title: issue.title,
    issue: { type: 'issue.created', externalId: issue.id, shortId: issue.shortId,
      fingerprint, link: 'https://sentry.invalid/issues/' + issue.id + '/' },
  });
}

export function createSentryPoller(options: {
  read: SentryReader;
  cursor: Cursor;
  minutes: number;
  publish: (event: RoutedEvent) => string | undefined;
  onError: () => void;
}) {
  if (!Number.isInteger(options.minutes) || options.minutes < 1 || options.minutes > 5) throw new Error('Invalid poll interval');
  const pull = sentryClient(options.read);
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<string[]> | undefined;
  let stopped = false;
  let asleep = false;

  async function collect(inject: boolean) {
    const result = new Set<string>();
    const visited = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const cursor = options.cursor.read();
      const page = await pull(cursor, inject && i === 0);
      if (stopped || asleep) return [...result];
      if (visited.has(page.next)) throw new Error('Sentry cursor cycle');
      visited.add(page.next);
      // Normalize the full page before publishing its first event.
      const events = page.issues.map(normalizeIssue);
      for (const event of events) {
        const run = options.publish(event);
        if (run) result.add(run);
      }
      // Commit last. A crash during delivery replays the page into the same unique event keys.
      options.cursor.save(cursor, page.next);
      if (!page.more) return [...result];
    }
    throw new Error('Page budget exceeded');
  }
  function poll(inject = false): Promise<string[]> {
    if (stopped || asleep) return Promise.resolve([]);
    if (pending) {
      if (!inject) return pending;
      const retry = () => poll(true);
      return pending.then(retry, retry);
    }
    pending = collect(inject).finally(() => { pending = undefined; });
    return pending;
  }
  function resume() {
    if (stopped) return;
    asleep = false;
    clearInterval(timer);
    timer = setInterval(() => { void poll().catch(options.onError); }, 60_000 * options.minutes);
    timer.unref();
    return poll().catch(options.onError);
  }
  return {
    poll, resume,
    suspend() { asleep = true; clearInterval(timer); },
    async close() { stopped = true; clearInterval(timer); await pending?.catch(() => {}); },
  };
}
