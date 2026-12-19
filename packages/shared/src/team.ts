import { z } from 'zod';
import { secretRef } from './files.ts';
import { executionId, inboxSnapshot, runId, runSummary, slotCount } from './ipc.ts';
import { routedEvent } from './routing.ts';
import { digest, graphRevision, plainInstruction, projectName, referenceName, sourceKind, versionedWorkflow } from './workflows.ts';

// Team mode (S5-01): a headless team core, n8n in queue mode, a relay and agent hosts.
// These are wire schemas only. Each side validates what it receives.

/** Bumped on any incompatible change of the team core, relay or agent host protocol. */
export const teamProtocolVersion = 1;

const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const counter = z.int().nonnegative();
const label = z.string().trim().min(1).max(128);
const semver = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/);
const listenHost = z.union([z.literal('127.0.0.1'), z.literal('0.0.0.0'), z.literal('::')]);
const port = z.int().min(0).max(65535);

export const deploymentMode = z.enum(['solo', 'team']);

// TODO(open-question-8): the real address and certificate authority of the team server.
// Until then only HTTPS is accepted, including the local stand on 127.0.0.1.
export const teamServerUrl = z.string().max(256).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash && value === url.origin + '/';
}, 'Expected an HTTPS origin such as https://flow.example/');

export const teamUser = z.strictObject({ id: uuid, name: label });
export type TeamUser = z.infer<typeof teamUser>;

export const teamSettings = z.strictObject({
  mode: deploymentMode,
  server: teamServerUrl.nullable(),
  /** The device token itself lives in the OS keychain; only its reference is stored. */
  device: z.strictObject({ id: uuid, credential: secretRef }).nullable(),
}).refine(value => value.mode === 'solo' || (value.server !== null && value.device !== null),
  'Team mode needs an enrolled device');
export type TeamSettings = z.infer<typeof teamSettings>;
export const teamSettingsDefaults: TeamSettings = { mode: 'solo', server: null, device: null };

// Enrollment: an administrator issues a one-time code, the desktop exchanges it for a device token.
// Crockford-style alphabet without 0/O and 1/I/L.
export const enrollmentCode = z.string().regex(/^[A-HJKMNP-Z2-9]{4}(?:-[A-HJKMNP-Z2-9]{4}){3}$/);
export const deviceToken = z.string().regex(/^flt_[A-Za-z0-9_-]{43}$/);
export const teamEnrollRequest = z.strictObject({
  protocol: z.literal(teamProtocolVersion), code: enrollmentCode, device: label,
  platform: z.enum(['darwin', 'win32', 'linux']), appVersion: semver,
});
/** Crosses only from the team core to the desktop core, never to the renderer. */
export const teamEnrollResponse = z.strictObject({
  protocol: z.literal(teamProtocolVersion), server: uuid, deviceId: uuid, user: teamUser, token: deviceToken,
});
export type TeamEnrollRequest = z.infer<typeof teamEnrollRequest>;
export type TeamEnrollResponse = z.infer<typeof teamEnrollResponse>;

const usage = z.strictObject({ busy: counter, total: counter }).refine(slots => slots.busy <= slots.total);
export const teamConnection = z.enum(['solo', 'connecting', 'online', 'unreachable', 'unauthorized', 'incompatible']);
export const teamStatus = z.strictObject({
  state: teamConnection,
  server: teamServerUrl.nullable(),
  user: teamUser.nullable(),
  checkedAt: timestamp.nullable(),
  version: semver.nullable(),
  engine: z.strictObject({ workers: counter, slots: usage }).nullable(),
  agents: z.strictObject({ hosts: counter, online: counter, slots: usage }).refine(a => a.online <= a.hosts).nullable(),
}).refine(status => status.state === 'solo'
  ? status.server === null && status.user === null && status.engine === null && status.agents === null
  : status.server !== null)
  .refine(status => status.state !== 'online' ||
    (status.user !== null && status.version !== null && status.engine !== null && status.agents !== null && status.checkedAt !== null));
export type TeamStatus = z.infer<typeof teamStatus>;

// Relay: webhooks are verified, stored, and handed out per consumer by sequence number.
export const relayConsumer = z.string().regex(/^(?:team-core|device-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/);
const gitlabPath = z.string().max(255).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/);
export const relaySourceConfig = z.strictObject({
  source: sourceKind, scheme: z.enum(['hmac-sha256', 'token']), secret: secretRef,
  maxBytes: z.int().min(1024).max(1_048_576),
  /** GitLab only: full path (group/project) to the Flow project name. Unlisted projects are ignored. */
  projects: z.record(gitlabPath, projectName).optional(),
}).refine(config => (config.source === 'gitlab') === (config.scheme === 'token'),
  'GitLab sends a shared token; Sentry and Jira sign the body')
  .refine(config => (config.source === 'gitlab') === (config.projects !== undefined && Object.keys(config.projects).length > 0),
    'GitLab needs an explicit project map: short names are ambiguous across groups');
export const relayEvent = z.strictObject({ sequence: z.int().positive(), id: uuid, receivedAt: timestamp, event: routedEvent });
export const relayPullRequest = z.strictObject({
  protocol: z.literal(teamProtocolVersion), consumer: relayConsumer, after: counter,
  limit: z.int().min(1).max(100), waitSeconds: z.int().min(0).max(30),
});
// gap: events this consumer had not acknowledged were removed by age; the consumer resumes after them.
export const relayPage = z.strictObject({ events: z.array(relayEvent).max(100), next: counter, more: z.boolean(), gap: z.literal(true).optional() })
  .refine(page => page.events.every((item, i) => i === 0 || item.sequence > page.events[i - 1]!.sequence), 'Unordered page')
  .refine(page => page.events.length === 0 || page.next === page.events.at(-1)!.sequence, 'Cursor must follow the last event')
  .refine(page => page.events.length > 0 || !page.more, 'An empty page cannot have more');
export const relayAck = z.strictObject({ protocol: z.literal(teamProtocolVersion), consumer: relayConsumer, through: z.int().positive() });
/** Read by apps/relay at start. Tokens and signing keys are references, never values. */
export const relayConfig = z.strictObject({
  // TODO(open-question-8): the address and certificates on the real server.
  listen: z.strictObject({ host: listenHost, port }), // 0 picks a free port (tests)
  tls: z.strictObject({ cert: z.string().min(1).max(4096), key: z.string().min(1).max(4096) }).nullable(),
  sources: z.array(relaySourceConfig).min(1).max(3).refine(list => new Set(list.map(item => item.source)).size === list.length, 'Duplicate source'),
  consumers: z.array(z.strictObject({ consumer: relayConsumer, token: secretRef })).min(1).max(256)
    .refine(list => new Set(list.map(item => item.consumer)).size === list.length, 'Duplicate consumer'),
  retentionDays: z.int().min(1).max(90),
  hooksPerMinute: z.int().min(1).max(6000),
}).refine(config => config.tls !== null || config.listen.host === '127.0.0.1', 'Without TLS the relay listens on loopback only');
export type RelayConfig = z.infer<typeof relayConfig>;
/** Where a desktop pulls relay events: an HTTPS origin, or plain HTTP to the loopback stand only. */
export const relayEndpoint = z.string().max(256).refine(value => {
  if (teamServerUrl.safeParse(value).success) return true;
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port && value === url.origin + '/';
}, 'Expected an HTTPS origin or http://127.0.0.1:<port>/');
export const relayToken = z.string().regex(/^[\x21-\x7e]{32,512}$/);
/** Stored by the desktop core. The token is a keychain reference until the core hands it to the connectors process. */
export const relayTarget = z.strictObject({ endpoint: relayEndpoint, consumer: relayConsumer, token: secretRef });
export type RelayTarget = z.infer<typeof relayTarget>;
// Core ↔ connectors process. Only the connectors process talks to the network.
export const relayWorkerRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('relay.pull'), id: uuid, endpoint: relayEndpoint, consumer: relayConsumer, token: relayToken,
    after: counter, limit: z.int().min(1).max(100), waitSeconds: z.int().min(0).max(25) }),
  z.strictObject({ type: z.literal('relay.ack'), id: uuid, endpoint: relayEndpoint, consumer: relayConsumer, token: relayToken,
    through: z.int().positive() }),
]);
export const relayWorkerResponse = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('relay.page'), id: uuid, page: relayPage }),
  z.strictObject({ type: z.literal('relay.acked'), id: uuid, acked: counter }),
  z.strictObject({ type: z.literal('relay.error'), id: uuid,
    reason: z.enum(['unreachable', 'unauthorized', 'cursor', 'busy', 'invalid']) }),
]);
export type RelayWorkerRequest = z.infer<typeof relayWorkerRequest>;
export type RelayWorkerResponse = z.infer<typeof relayWorkerResponse>;
export type RelayEvent = z.infer<typeof relayEvent>;
export type RelayPage = z.infer<typeof relayPage>;
export type RelayPullRequest = z.infer<typeof relayPullRequest>;
export type RelayAck = z.infer<typeof relayAck>;
export type RelaySourceConfig = z.infer<typeof relaySourceConfig>;

// Agent hosts: one per machine or VM, with its own CODEX_HOME and service ChatGPT account.
export const agentHostId = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
export const agentHostHello = z.strictObject({
  protocol: z.literal(teamProtocolVersion), hostId: agentHostId, platform: z.enum(['darwin', 'win32', 'linux']),
  codexVersion: semver, slots: slotCount, computerUse: z.boolean(), mode: z.enum(['live', 'replay']),
}).refine(host => host.platform !== 'linux' || !host.computerUse, 'Computer use is not available on Linux');
export const agentLease = z.strictObject({
  leaseId: uuid, hostId: agentHostId, runId, executionId, slot: counter, screen: z.boolean(), expiresAt: timestamp,
});
/** The team core asks for a slot per run; the screen only for computer use, one run at a time. */
export const agentLeaseRequest = z.strictObject({ protocol: z.literal(teamProtocolVersion), runId, executionId, screen: z.boolean() });
export const agentRole = z.enum(['analyst', 'developer', 'reviewer']);
// Paths, roles, prompts and secrets are resolved by the team core, as with the local node bridge.
// The host gets the resolved prompt and input as data; it never reads workflow files.
export const agentTask = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('worktree.prepare'), taskId: uuid, lease: agentLease, repository: label, base: label }),
  z.strictObject({ kind: z.literal('worktree.remove'), taskId: uuid, lease: agentLease }),
  z.strictObject({ kind: z.literal('thread.start'), taskId: uuid, lease: agentLease, role: agentRole, step: label,
    model: referenceName, prompt: plainInstruction, input: plainInstruction }),
  /** target is the taskId of the thread.start to stop: the Codex thread id is known only at the end. */
  z.strictObject({ kind: z.literal('thread.interrupt'), taskId: uuid, lease: agentLease, target: uuid }),
]);
export const agentTaskResult = z.strictObject({
  taskId: uuid, leaseId: uuid, outcome: z.enum(['done', 'failed', 'interrupted', 'expired']),
  threadId: uuid.optional(), report: z.string().max(4096).optional(), diff: z.string().max(32768).optional(),
});
export const agentHostStatus = z.strictObject({
  hostId: agentHostId, online: z.boolean(), slots: usage, screen: runId.nullable(), seenAt: timestamp,
});
/** Read by apps/agent-host at start. The token is a reference to the secret shared with the team core. */
export const agentHostConfig = z.strictObject({
  hostId: agentHostId,
  // TODO(open-question-8): TLS between the team core and agent machines on the real server.
  listen: z.strictObject({ host: listenHost, port }),
  slots: slotCount,
  computerUse: z.boolean(),
  // TODO(open-question-2): live mode with the service account once code may leave for Codex.
  mode: z.enum(['live', 'replay']),
  token: secretRef,
  leaseMinutes: z.int().min(1).max(240),
  /** Plain HTTP beyond loopback only on a network that is declared internal (the stand). */
  insecureInternal: z.literal(true).optional(),
}).refine(config => config.listen.host === '127.0.0.1' || config.insecureInternal,
  'Without TLS the agent host listens on loopback only, unless the network is declared internal');
/** Agent hosts and the node bridge are reached only over the server's internal network. */
export const internalOrigin = z.string().max(256).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash && value === url.origin;
}, 'Expected an origin');
export type AgentHostConfig = z.infer<typeof agentHostConfig>;
export type AgentLeaseRequest = z.infer<typeof agentLeaseRequest>;
export type AgentHostHello = z.infer<typeof agentHostHello>;
export type AgentLease = z.infer<typeof agentLease>;
export type AgentTask = z.infer<typeof agentTask>;
export type AgentTaskResult = z.infer<typeof agentTaskResult>;
export type AgentHostStatus = z.infer<typeof agentHostStatus>;

// What the desktop shows for the team: runs and approval cards that live on the team core.
export const runLocation = z.enum(['local', 'team']);
export const teamRunSummary = runSummary.safeExtend({ location: z.literal('team'), host: agentHostId.nullable() });
/** What a team approval shows: the report of the agent step before it, as data (S5-08). */
export const teamApprovalContent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('report'), workflow: z.string().min(1).max(64), step: z.string().min(1).max(100), report: z.string().min(1).max(4096) }),
]);
/**
 * A card of the team inbox. The sequence grows with every change of the card on the server,
 * so a desktop that follows the cursor sees each card once and then its later states.
 */
export const teamInboxItem = inboxSnapshot.extend({
  content: teamApprovalContent, digest, location: z.literal('team'), server: uuid, sequence: z.int().positive(),
});
/** The same revision check as a local decision, addressed to one team server. A team card is approved or rejected. */
export const teamDecision = z.strictObject({
  server: uuid,
  decision: z.strictObject({ id: runId, version: z.int().positive(), digest, decision: z.enum(['approve', 'reject']) }),
});
export const teamInboxPage = z.strictObject({ items: z.array(teamInboxItem).max(50), next: counter, more: z.boolean() })
  .refine(page => page.items.every((item, i) => i === 0 || item.sequence > page.items[i - 1]!.sequence), 'Unordered page')
  .refine(page => page.items.length === 0 || page.next === page.items.at(-1)!.sequence, 'Cursor must follow the last card');
export type TeamRunSummary = z.infer<typeof teamRunSummary>;
export type TeamInboxItem = z.infer<typeof teamInboxItem>;
export type TeamDecision = z.infer<typeof teamDecision>;
export type TeamInboxPage = z.infer<typeof teamInboxPage>;
export type TeamApprovalContent = z.infer<typeof teamApprovalContent>;

// Publication to the team server: after the inbox approval the desktop core sends the
// approved copy. The server keeps it and deploys it into n8n; the source of truth stays
// the publisher's file in ~/.flow/workflows/.
export const teamPublication = z.strictObject({
  protocol: z.literal(teamProtocolVersion),
  card: z.strictObject({ id: uuid, digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  action: z.enum(['publish', 'unpublish']),
  version: versionedWorkflow,
  /** What the publisher saw on the server; a different current copy means a stale publication. */
  previous: graphRevision.nullable(),
}).refine(item => item.version.graph.deployment === 'team', 'Only team workflows are published to the server');
export const teamPublicationResult = z.strictObject({
  protocol: z.literal(teamProtocolVersion), workflowId: z.string().min(1).max(64),
  version: graphRevision, status: z.enum(['active', 'inactive']),
});
export type TeamPublication = z.infer<typeof teamPublication>;
export type TeamPublicationResult = z.infer<typeof teamPublicationResult>;

/** Read by apps/team-server at start. Keys are references, never values. */
export const teamServerConfig = z.strictObject({
  // TODO(open-question-8): the address and certificates on the real server.
  listen: z.strictObject({ host: listenHost, port }),
  tls: z.strictObject({ cert: z.string().min(1).max(4096), key: z.string().min(1).max(4096) }).nullable(),
  /** n8n in queue mode on the server's internal network, reached only through its public API. */
  n8n: z.strictObject({ origin: z.string().max(256), apiKey: secretRef }),
  enrollmentHours: z.int().min(1).max(168),
  /** Flow nodes on the n8n workers call the core here, over the internal network only. */
  // TODO(open-question-8): TLS for the bridge and agent hosts. Until then plain HTTP is allowed
  // on loopback, or on an address the operator declares internal (insecureInternal).
  bridge: z.strictObject({ host: z.union([z.literal('127.0.0.1'), z.ipv4()]), port: z.int().min(1).max(65535), token: secretRef,
    insecureInternal: z.literal(true).optional() })
    .refine(bridge => bridge.host === '127.0.0.1' || bridge.insecureInternal, 'Plain HTTP beyond loopback needs an internal network')
    .refine(bridge => bridge.host !== '0.0.0.0', 'Bind the bridge to the internal address').optional(),
  /** Seals n8n resume addresses of waiting approvals in team.db (S5-08); required with the bridge. */
  stateKey: secretRef.optional(),
  agentHosts: z.array(z.strictObject({ id: agentHostId, origin: internalOrigin, token: secretRef, insecureInternal: z.literal(true).optional() })
    .refine(host => host.origin.startsWith('https:') || /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(host.origin) || host.insecureInternal,
      'Plain HTTP to an agent host needs an internal network')).max(16)
    .refine(hosts => new Set(hosts.map(host => host.id)).size === hosts.length, 'Duplicate agent host').optional(),
}).refine(config => config.tls !== null || config.listen.host === '127.0.0.1', 'Without TLS the team server listens on loopback only')
  .refine(config => !config.bridge || config.stateKey, 'The node bridge needs a state key for approvals');
export type TeamServerConfig = z.infer<typeof teamServerConfig>;
