import { z } from 'zod';
import { secretRef } from './files.ts';
import { executionId, runId, slotCount, teamDecision } from './ipc.ts';
import { agentHostId, deviceToken, teamEnrollRequest, teamProtocolVersion, teamServerUrl } from './team-core.ts';
import { routedEvent } from './routing.ts';
import { pollSchedule } from './local-server.ts';
import { pollableConnection } from './services.ts';
import { graphRevision, plainInstruction, projectName, referenceName, sourceKind, versionedWorkflow } from './workflows.ts';

// Team mode (S5-01): a headless team core, n8n in queue mode, a relay and agent hosts.
// These are wire schemas only. Each side validates what it receives. Settings, status and
// card content live in team-core.ts, which ipc.ts can import without a cycle.
export * from './team-core.ts';

const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const counter = z.int().nonnegative();
const label = z.string().trim().min(1).max(128);
const semver = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/);
const usage = z.strictObject({ busy: counter, total: counter }).refine(slots => slots.busy <= slots.total);
const listenHost = z.union([z.literal('127.0.0.1'), z.literal('0.0.0.0'), z.literal('::')]);
const port = z.int().min(0).max(65535);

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
  // broker: the team core pulls for enrolled devices as device-<id> with its own token (S5-15).
  consumers: z.array(z.strictObject({ consumer: relayConsumer, token: secretRef, broker: z.literal(true).optional() })).min(1).max(256)
    .refine(list => new Set(list.map(item => item.consumer)).size === list.length, 'Duplicate consumer')
    .refine(list => list.every(item => !item.broker || item.consumer === 'team-core'), 'Only the team core brokers for devices'),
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
    model: referenceName, prompt: plainInstruction, input: plainInstruction,
    /** The process's own Codex memory in the agent service's CODEX_HOME (S6-14); absent means none. */
    memory: z.boolean().optional() }),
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
  // Like the bridge, one address only: a machine with computer use has more interfaces (S5-14).
  listen: z.strictObject({ host: z.union([z.literal('127.0.0.1'), z.ipv4()])
    .refine(host => host !== '0.0.0.0', 'Bind the agent host to its internal address'), port }),
  slots: slotCount,
  computerUse: z.boolean(),
  // TODO(open-question-2): live mode with the service account once code may leave for Codex.
  mode: z.enum(['live', 'replay']),
  token: secretRef,
  leaseMinutes: z.int().min(1).max(240),
  /** Codex memory for process threads in this host's own CODEX_HOME (S6-14), kept apart from any chat. */
  memory: z.boolean().optional(),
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

/** What the server applied for this user (GET /v1/publications/:id); extra fields are ignored. */
export const teamPublicationState = z.object({ status: z.enum(['active', 'inactive']), applied: graphRevision.nullable() });
export type TeamPublicationState = z.infer<typeof teamPublicationState>;

// The desktop reaches the team core only through the connectors process (rule 5: no network in
// the main process). The core sends the server, the token from the keychain and the extra
// certificate authority of the stand; the worker answers the HTTP status and the parsed JSON body,
// which the core validates per request.
// TODO(open-question-8): the real server address; until then the worker reaches only loopback.
export const teamCa = z.string().max(65_536)
  .regex(/^(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*)+$/);
const teamCall = { id: uuid, server: teamServerUrl, ca: teamCa.nullable() };
/**
 * Relay events for personal workflows through the team core (S5-15): the core pulls as
 * device-<id> for the authenticated device, so the desktop has no relay token of its own.
 */
export const teamDeviceRelayPull = z.strictObject({ protocol: z.literal(teamProtocolVersion), after: counter,
  limit: z.int().min(1).max(100), waitSeconds: z.int().min(0).max(25) });
export const teamDeviceRelayAck = z.strictObject({ protocol: z.literal(teamProtocolVersion), through: z.int().positive() });
export type TeamDeviceRelayPull = z.infer<typeof teamDeviceRelayPull>;
const deviceCall = { ...teamCall, token: deviceToken };
export const teamWorkerRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('team.enroll'), ...teamCall, enroll: teamEnrollRequest }),
  z.strictObject({ type: z.literal('team.me'), ...deviceCall }),
  z.strictObject({ type: z.literal('team.publish'), ...deviceCall, publication: teamPublication }),
  z.strictObject({ type: z.literal('team.publication'), ...deviceCall, workflowId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) }),
  z.strictObject({ type: z.literal('team.inbox'), ...deviceCall, after: counter, waitSeconds: z.int().min(0).max(25) }),
  z.strictObject({ type: z.literal('team.decide'), ...deviceCall, decision: teamDecision }),
  z.strictObject({ type: z.literal('team.runs'), ...deviceCall }),
  z.strictObject({ type: z.literal('team.relay.pull'), ...deviceCall, pull: teamDeviceRelayPull }),
  z.strictObject({ type: z.literal('team.relay.ack'), ...deviceCall, ack: teamDeviceRelayAck }),
]);
export const teamWorkerResponse = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('team.reply'), id: uuid, status: z.int().min(200).max(599), body: z.unknown() }),
  /** untrusted: the TLS check failed; invalid: the answer was not JSON or too large. */
  z.strictObject({ type: z.literal('team.error'), id: uuid, reason: z.enum(['unreachable', 'untrusted', 'invalid']) }),
]);
export type TeamWorkerRequest = z.infer<typeof teamWorkerRequest>;
export type TeamWorkerResponse = z.infer<typeof teamWorkerResponse>;

/** Read by apps/team-server at start. Keys are references, never values. */
export const teamServerConfig = z.strictObject({
  // TODO(open-question-8): the address and certificates on the real server.
  listen: z.strictObject({ host: listenHost, port }),
  tls: z.strictObject({ cert: z.string().min(1).max(4096), key: z.string().min(1).max(4096) }).nullable(),
  /** n8n in queue mode on the server's internal network, reached only through its public API. */
  n8n: z.strictObject({ origin: z.string().max(256), apiKey: secretRef }),
  enrollmentHours: z.int().min(1).max(168),
  /** n8n workers in queue mode and their --concurrency, shown to desktops as server slots (S5-10). */
  engine: z.strictObject({ workers: z.int().min(1).max(64), concurrency: slotCount }).optional(),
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
  /**
   * The relay, pulled as team-core (S5-15): its events start team workflows on the server, and the
   * core brokers pulls for enrolled desktops as device-<id>. ca is a PEM file of the relay's own
   * authority; without it only the system authorities are trusted.
   */
  relay: z.strictObject({ origin: internalOrigin.refine(value => value.startsWith('https:'), 'The relay is reached over TLS only'),
    ca: z.string().min(1).max(4096).optional(), token: secretRef }).optional(),
  /**
   * The local server polls company systems instead of the relay (S6-06). Each schedule names one of
   * the connections; their tokens are references resolved by the secret provider of the VM.
   */
  connections: z.array(pollableConnection).max(32)
    .refine(items => new Set(items.map(item => item.name)).size === items.length, 'Duplicate connection name').optional(),
  polling: z.array(pollSchedule).max(32)
    .refine(items => new Set(items.map(item => item.connection)).size === items.length, 'One schedule per connection').optional(),
}).refine(config => config.tls !== null || config.listen.host === '127.0.0.1', 'Without TLS the team server listens on loopback only')
  .refine(config => (config.polling ?? []).every(schedule => (config.connections ?? []).some(item => item.name === schedule.connection)),
    'A schedule names an unknown connection')
  .refine(config => !config.bridge || config.stateKey, 'The node bridge needs a state key for approvals');
export type TeamServerConfig = z.infer<typeof teamServerConfig>;
