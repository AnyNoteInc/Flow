import { z } from 'zod';
import { secretRef } from './files.ts';
import { referenceName } from './workflows.ts';

// Company systems of the stage 6 pilot (S6-02): GitLab, Sentry and Jira are polled, Exchange
// carries mail, Grafana, Elasticsearch and Jaeger are read by agents through Flow's own MCP
// servers. Addresses come from settings; tokens and passwords are ${secret:…} references only.
// In the pilot the desktop core reads them (S6-R); the team core can read the same schemas later.

/**
 * A company system's address: HTTPS only, no credentials, query or fragment. A path prefix is
 * allowed because Jira and GitLab often live under one (https://tools.example/jira/).
 */
export const serviceOrigin = z.string().max(256).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname.endsWith('/') && !url.pathname.includes('//') && !/\/\.\.?\//.test(url.pathname) && value === url.href;
}, 'Expected an HTTPS address such as https://sentry.example/ (with a trailing slash)');

/** The company's certificate authority, when the system's certificate is not in the OS store. */
export const companyCa = z.string().max(65_536)
  .regex(/^(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*)+$/);

const sentrySlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const gitlabProjectPath = z.string().max(255).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/)
  .refine(path => !path.split('/').some(part => part === '.' || part === '..'));
export const jiraProjectKey = z.string().regex(/^[A-Z][A-Z0-9_]{1,19}$/);
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const list = <T extends z.ZodType>(item: T, max: number) => z.array(item).min(1).max(max).refine(unique, 'Duplicate entry');
const common = { name: referenceName, origin: serviceOrigin, ca: companyCa.optional() };

/**
 * How hard one poll may press a company API (S6-06). The interval between polls is set per source
 * in «Наблюдения» (1–5 minutes). Objects changed within the last settleSeconds wait for the next poll,
 * so a search index that lags behind the database loses nothing.
 */
export const pollLimits = z.strictObject({
  pageSize: z.int().min(10).max(100), maxPages: z.int().min(1).max(20), settleSeconds: z.int().min(0).max(300),
});
export const defaultPollLimits = pollLimits.parse({ pageSize: 50, maxPages: 5, settleSeconds: 30 });
const polling = { polling: pollLimits.optional() };

export const sentryConnection = z.strictObject({
  kind: z.literal('sentry'), ...common, organization: sentrySlug, projects: list(sentrySlug, 50), token: secretRef, ...polling,
});
export const gitlabConnection = z.strictObject({
  kind: z.literal('gitlab'), ...common, projects: list(gitlabProjectPath, 100), token: secretRef, ...polling,
});
/** Jira Server or Data Center: a personal access token as Bearer, or a user and password as Basic. */
export const jiraConnection = z.strictObject({
  kind: z.literal('jira'), ...common, projects: list(jiraProjectKey, 50), ...polling,
  auth: z.discriminatedUnion('scheme', [
    z.strictObject({ scheme: z.literal('bearer'), token: secretRef }),
    z.strictObject({ scheme: z.literal('basic'), user: referenceName, password: secretRef }),
  ]),
});

/** Exchange Server on premises over EWS (question 6, S6-10). */
export const exchangeUser = z.string().max(256).regex(/^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\\[A-Za-z0-9][A-Za-z0-9._-]{0,103}|[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190})$/,
  'Expected DOMAIN\\user or user@domain');
export const mailboxAddress = z.email().max(254);
// Chromium checks the server's certificate against the macOS store, so there is no CA of its own here.
export const exchangeConnection = z.strictObject({
  kind: z.literal('exchange'), name: referenceName,
  ews: z.string().max(256).refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname.toLowerCase() === '/ews/exchange.asmx' && value === url.href;
  }, 'Expected https://<server>/EWS/Exchange.asmx'),
  mailbox: mailboxAddress,
  // Chromium's network stack signs in (S6-10). NTLM and Basic take the password from the keychain;
  // Negotiate uses the Kerberos ticket of the Mac and keeps no password at all.
  auth: z.discriminatedUnion('scheme', [
    z.strictObject({ scheme: z.enum(['ntlm', 'basic']), user: exchangeUser, password: secretRef }),
    z.strictObject({ scheme: z.literal('negotiate') }),
  ]),
});
/**
 * Where the mailbox reader stands: the EWS sync state of the inbox. `b:` while the first pass
 * only records what is already there, `s:` once new letters are read.
 */
export const ewsCursor = z.string().max(32770).regex(/^[bs]:(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);

/** Every observability read is bounded: time, rows and bytes (S6-12). */
export const observabilityLimits = z.strictObject({
  timeoutSeconds: z.int().min(1).max(60), maxResults: z.int().min(1).max(1000),
  maxRangeHours: z.int().min(1).max(168), maxBytes: z.int().min(1024).max(4 * 1024 * 1024),
});
export const defaultObservabilityLimits = observabilityLimits.parse({ timeoutSeconds: 20, maxResults: 200, maxRangeHours: 24, maxBytes: 1024 * 1024 });
export const datasourceUid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
/** An index pattern; a bare * would open every index, so a prefix is required. */
export const indexPattern = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}\*?$/);
export const jaegerService = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/);
export const grafanaConnection = z.strictObject({
  kind: z.literal('grafana'), ...common, token: secretRef, datasources: list(datasourceUid, 20), limits: observabilityLimits,
});
export const elasticsearchConnection = z.strictObject({
  kind: z.literal('elasticsearch'), ...common, indices: list(indexPattern, 20), limits: observabilityLimits,
  auth: z.discriminatedUnion('scheme', [
    z.strictObject({ scheme: z.literal('apiKey'), key: secretRef }),
    z.strictObject({ scheme: z.literal('basic'), user: referenceName, password: secretRef }),
  ]),
});
/** Jaeger's query service. Services may be empty: then every service it knows is readable. */
export const jaegerConnection = z.strictObject({
  kind: z.literal('jaeger'), ...common, token: secretRef.optional(),
  services: z.array(jaegerService).max(50).refine(unique, 'Duplicate entry'), limits: observabilityLimits,
});

/**
 * Telegram under the user's own account through TDLib (S6-11). The application's api_id and
 * api_hash come from my.telegram.org; the hash is a secret. Only the chosen chats are read.
 */
export const telegramConnection = z.strictObject({
  kind: z.literal('telegram'), name: referenceName, apiId: z.int().min(1).max(2147483647), apiHash: secretRef,
  chats: z.array(z.string().regex(/^-?[1-9][0-9]{0,18}$/)).max(100).refine(unique, 'Duplicate entry'),
  /** What the chosen chats were called when they were picked: for the person only. */
  titles: z.record(z.string().regex(/^-?[1-9][0-9]{0,18}$/), z.string().min(1).max(180)).optional(),
}).refine(value => Object.keys(value.titles ?? {}).every(id => value.chats.includes(id)), 'Unknown chat');

export const pollableConnection = z.discriminatedUnion('kind', [sentryConnection, gitlabConnection, jiraConnection]);
export const observabilityConnection = z.discriminatedUnion('kind', [grafanaConnection, elasticsearchConnection, jaegerConnection]);
export const serviceConnection = z.discriminatedUnion('kind', [
  sentryConnection, gitlabConnection, jiraConnection, exchangeConnection, grafanaConnection, elasticsearchConnection, jaegerConnection,
  telegramConnection,
]);
export const serviceKind = z.enum(['sentry', 'gitlab', 'jira', 'exchange', 'grafana', 'elasticsearch', 'jaeger', 'telegram']);
/** Connection names are unique across kinds: a workflow node names one without its kind. */
export const serviceConnections = z.array(serviceConnection).max(64)
  .refine(items => unique(items.map(item => item.name)), 'Duplicate connection name');

/** What a connection check found, so the settings can say what to fix. */
export const serviceCheck = z.strictObject({
  name: referenceName,
  result: z.enum(['ok', 'address', 'certificate', 'credentials', 'permissions', 'unreachable', 'incompatible']),
  checkedAt: z.iso.datetime({ offset: true }),
  /** The project the check stopped at, when one of them is missing or closed to the token. */
  subject: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./-]{0,254}$/).optional(),
});

// What agents and inbox cards see of the company's Sentry and Jira (S6-09): a projection with
// bounded sizes. Request bodies, cookies, user data, breadcrumbs and extra context of a Sentry
// event never leave the connectors process.
const line = z.string().max(500);
export const sentryFrame = z.strictObject({
  file: z.string().max(300), function: z.string().max(200), line: z.int().nonnegative().optional(), inApp: z.boolean(),
});
export const sentryEventSummary = z.strictObject({
  issue: z.string().regex(/^[1-9][0-9]{0,15}$/), event: z.string().regex(/^[0-9a-f]{32}$/),
  at: z.iso.datetime({ offset: true }), platform: z.string().max(40),
  exceptions: z.array(z.strictObject({ type: z.string().max(200), value: line, frames: z.array(sentryFrame).max(40) })).max(5),
  tags: z.array(z.strictObject({ key: z.enum(['environment', 'release', 'transaction', 'level', 'runtime', 'os', 'browser']), value: z.string().max(200) })).max(7),
});
export const jiraIssueSummary = z.strictObject({
  key: z.string().regex(/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/), summary: z.string().min(1).max(255),
  status: z.string().max(100), type: z.string().max(100), priority: z.string().max(100).optional(),
  assignee: z.string().max(100).optional(),
});

export type ServiceConnection = z.infer<typeof serviceConnection>;
export type PollableConnection = z.infer<typeof pollableConnection>;
export type ObservabilityConnection = z.infer<typeof observabilityConnection>;
export type ExchangeConnection = z.infer<typeof exchangeConnection>;
export type ObservabilityLimits = z.infer<typeof observabilityLimits>;
export type ServiceKind = z.infer<typeof serviceKind>;
export type ServiceCheck = z.infer<typeof serviceCheck>;
export type EwsCursor = z.infer<typeof ewsCursor>;
export type TelegramConnection = z.infer<typeof telegramConnection>;
export type GrafanaConnection = z.infer<typeof grafanaConnection>;
export type ElasticsearchConnection = z.infer<typeof elasticsearchConnection>;
export type JaegerConnection = z.infer<typeof jaegerConnection>;
export type PollLimits = z.infer<typeof pollLimits>;
export type SentryEventSummary = z.infer<typeof sentryEventSummary>;
export type JiraIssueSummary = z.infer<typeof jiraIssueSummary>;
