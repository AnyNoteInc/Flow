import { batches } from './batches.js';
import { createHash } from 'node:crypto';
import { routedEvent, sentryCursor, sentryIssue, sentryPage,
  type RoutedEvent, type RunSummary, type SentryIssue, type SentryPage } from '@flow/shared';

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

function recordedIssueLink(id: string) {
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new Error('Unsupported recorded issue');
  return 'https://sentry.invalid/issues/' + id + '/';
}

export const recordedPaymentProject = 'billing';

// Older receipts carry the source id only inside the issue. Normalization
// stays generic. Only the recorded payment workflow requires this identity.
export function recordedIssueMatches(event: RunSummary['event'], workflowId?: string) {
  const { source, project, externalId, issue, fingerprint, eventType, state } = event;
  if (issue && (source !== 'sentry' || (externalId && externalId !== issue.externalId) ||
      (fingerprint && fingerprint !== issue.fingerprint) || issue.link !== recordedIssueLink(issue.externalId))) return false;
  if (workflowId !== 'sentry-fix') return true;
  return !!issue && project === recordedPaymentProject && issue.shortId === 'PAY-' + issue.externalId &&
    /^PAY-[1-9][0-9]{0,11}$/.test(issue.shortId) && (!eventType || eventType === 'issue.created') &&
    (!state || state === 'unresolved');
}

/**
 * S6-17.3a: an issue from the company's Sentry. Its link is the one the reader built from the
 * connection's address (S6-09), so an event can point only into that Sentry organization.
 */
export function companyIssueMatches(event: RunSummary['event'], connection?: { origin: string; organization: string }) {
  const { source, externalId, issue, fingerprint } = event;
  if (!issue) return true;
  if (!connection || source !== 'sentry' || (externalId && externalId !== issue.externalId) ||
    (fingerprint && fingerprint !== issue.fingerprint) || !/^[1-9][0-9]{0,15}$/.test(issue.externalId)) return false;
  return issue.link === new URL(`organizations/${connection.organization}/issues/${issue.externalId}/`, connection.origin).href;
}

export function normalizeIssue(input: SentryIssue, link?: string): RoutedEvent {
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
      // Issues from the company's Sentry carry their own link (S6-09); recordings keep the sample host.
      fingerprint, link: link ?? recordedIssueLink(issue.id) },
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
    return { next: page.next, more: page.more, events: page.issues.map(issue => normalizeIssue(issue)) };
  });
}
