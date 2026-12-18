import { createHash } from 'node:crypto';
import { processEvent, sentryCursor, sentryIssue, sentryPage,
  type ProcessEvent, type SentryIssue, type SentryPage } from '@flow/shared';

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

export function normalizeIssue(input: SentryIssue): ProcessEvent | undefined {
  const issue = sentryIssue.parse(input);
  if (issue.project.slug !== 'billing' || issue.status !== 'unresolved' || !['error', 'fatal'].includes(issue.level)) return;
  if (Date.parse(issue.lastSeen) < Date.parse(issue.firstSeen)) throw new Error('Invalid issue timestamps');
  const fingerprint = createHash('sha256').update(JSON.stringify(issue.fingerprint?.length ?
    issue.fingerprint : [issue.title])).digest('hex');
  // Use the event's first-seen day rather than poll time. A replay after sleep or
  // a crash will hit the same unique key, even if the local date changed.
  const window = Math.floor(Date.parse(issue.firstSeen) / 86_400_000);
  return processEvent.parse({
    source: 'sentry', project: issue.project.slug, key: issue.id + ':' + fingerprint + ':' + window,
    time: issue.firstSeen, title: issue.title.length <= 200 ? issue.title : 'Ошибка ' + issue.shortId,
    issue: { type: 'issue.created', externalId: issue.id, shortId: issue.shortId,
      fingerprint, link: 'https://sentry.invalid/issues/' + issue.id + '/' },
  });
}

export function createSentryPoller(options: {
  read: SentryReader;
  cursor: Cursor;
  minutes: number;
  publish: (event: ProcessEvent) => string;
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
      for (const event of events) if (event) result.add(options.publish(event));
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
