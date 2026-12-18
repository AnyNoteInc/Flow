import { sentryClient } from '@flow/integrations';
import { sentryPage } from '@flow/shared';
import fixture from './fixtures/sentry.json' with { type: 'json' };

export function recordedSentry() {
  const initial = sentryPage.parse(fixture);
  return sentryClient(async (after, inject) => {
    if (after === null) return initial;
    if (!inject) return { issues: [], next: after, more: false };
    const id = String(Number(after.split(':')[1]) + 1);
    // Re-reading a page after a failed commit must reproduce the same event.
    const now = new Date(Date.parse(initial.issues[0]!.lastSeen) + Number(id) * 1000).toISOString();
    const issue = { ...initial.issues[0]!, id, shortId: 'PAY-' + id, firstSeen: now, lastSeen: now };
    return { issues: [issue], next: 'sample:' + id, more: false };
  });
}
