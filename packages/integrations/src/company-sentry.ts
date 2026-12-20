import { z } from 'zod';
import { credentialLiteral, sentryEventSummary, type SentryEventSummary } from '@flow/shared';
import { ApiFailure, call, type ApiTransport } from './company-api.js';

// Sentry of the company (S6-09): the latest event of an issue, reduced to what a fix needs —
// exception types and messages, stack frames and a few tags. Request bodies, cookies, user data,
// breadcrumbs and extra context stay in Sentry. Text that looks like a secret is replaced.
const frame = z.looseObject({
  filename: z.string().nullish(), absPath: z.string().nullish(), function: z.string().nullish(),
  lineNo: z.int().nullish(), inApp: z.boolean().nullish(),
});
const eventBody = z.looseObject({
  eventID: z.string(), groupID: z.string().optional(), dateCreated: z.string(), platform: z.string().nullish(),
  tags: z.array(z.looseObject({ key: z.string(), value: z.string() })).optional(),
  entries: z.array(z.looseObject({ type: z.string(), data: z.unknown() })).optional(),
});
const exceptionData = z.looseObject({ values: z.array(z.looseObject({
  type: z.string().nullish(), value: z.string().nullish(), stacktrace: z.looseObject({ frames: z.array(frame).nullish() }).nullish(),
})).nullish() });
const tagKeys = ['environment', 'release', 'transaction', 'level', 'runtime', 'os', 'browser'] as const;
const hidden = 'Скрыто: похоже на секрет';
const clean = (value: string | null | undefined, max: number) => {
  const text = (value ?? '').replace(/[\p{Cc}]/gu, ' ').trim().slice(0, max);
  return credentialLiteral(text) ? hidden : text;
};

export function sentryApi(transport: ApiTransport, organization: string) {
  const org = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).parse(organization);
  async function latestEvent(issue: string): Promise<SentryEventSummary> {
    const id = z.string().regex(/^[1-9][0-9]{0,15}$/).parse(issue);
    const response = await call(transport, { path: `api/0/organizations/${org}/issues/${id}/events/latest/`, query: [] });
    const result = eventBody.safeParse(response.body);
    if (!result.success) throw new ApiFailure('incompatible');
    const event = result.data;
    if (event.groupID !== undefined && event.groupID !== id) throw new ApiFailure('incompatible');
    const exceptions = (event.entries ?? []).filter(entry => entry.type === 'exception').flatMap(entry => {
      const data = exceptionData.safeParse(entry.data);
      return data.success ? data.data.values ?? [] : [];
    }).slice(0, 5).map(value => ({
      type: clean(value.type, 200) || 'Error', value: clean(value.value, 500),
      // Sentry lists frames from the outermost call; the last ones are where it failed.
      frames: (value.stacktrace?.frames ?? []).slice(-40).map(item => ({
        file: clean(item.filename ?? item.absPath, 300), function: clean(item.function, 200),
        ...(typeof item.lineNo === 'number' && item.lineNo >= 0 && { line: item.lineNo }), inApp: !!item.inApp,
      })),
    }));
    const tags = (event.tags ?? []).filter((tag): tag is { key: (typeof tagKeys)[number]; value: string } =>
      (tagKeys as readonly string[]).includes(tag.key)).slice(0, 7).map(tag => ({ key: tag.key, value: clean(tag.value, 200) }));
    return sentryEventSummary.parse({
      issue: id, event: event.eventID.replace(/-/g, '').toLowerCase(), at: new Date(Date.parse(event.dateCreated)).toISOString(),
      platform: clean(event.platform, 40) || 'other', exceptions, tags,
    });
  }
  return { latestEvent };
}
