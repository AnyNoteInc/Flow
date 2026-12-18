import { batches } from './batches.js';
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
  const fetch = sentryClient(options.read);
  return batches<boolean>(options, async (cursor, inject) => {
    const page = await fetch(cursor, !!inject);
    return { next: page.next, more: page.more, events: page.issues.map(normalizeIssue) };
  });
}
