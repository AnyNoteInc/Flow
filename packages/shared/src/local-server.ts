import { z } from 'zod';
import { secretName } from './files.ts';
import { enrollmentCode, teamServerUrl } from './team-core.ts';
import { companyCa, serviceOrigin } from './services.ts';
import { referenceName } from './workflows.ts';

// The local server of the stage 6 pilot (S6-01): a Lima VM on the employee's laptop under the
// launchd service flow-local, and the agent service on the Mac itself. The desktop talks to
// flow-local over a 0600 Unix socket, one JSON object per line; each side validates what it reads.

/** Bumped on any incompatible change of the desktop ↔ flow-local protocol. */
export const localProtocolVersion = 1;

const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const counter = z.int().nonnegative();
const semver = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/);

/** The local server's API is forwarded to the host's loopback only. */
export const localServerUrl = teamServerUrl.refine(value => new URL(value).hostname === '127.0.0.1',
  'The local server listens on 127.0.0.1 only');

export const localResources = z.strictObject({
  cpus: z.int().min(1).max(16), memoryGiB: z.int().min(2).max(64), diskGiB: z.int().min(10).max(500),
});
export const defaultLocalResources = localResources.parse({ cpus: 2, memoryGiB: 4, diskGiB: 20 });

/**
 * Where the VM image and container images come from (question 10). Absent means the official
 * sources; a company mirror changes the address only, the pinned digests stay the same.
 */
export const imageMirror = z.strictObject({
  /** Serves the pinned VM image files under their original names. */
  vm: serviceOrigin.optional(),
  /** A registry mirror (host[:port]) for the pinned container images. */
  registry: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/).optional(),
  ca: companyCa.optional(),
}).refine(mirror => mirror.vm || mirror.registry, 'Name at least one mirror');

export const localServerState = z.enum(['absent', 'installing', 'starting', 'running', 'stopping', 'stopped', 'updating', 'failed']);
/**
 * Why the local server is not running: virtualization unavailable, a download or digest failed,
 * the disk is full, the core is unhealthy, restarts gave up, or an update was rolled back.
 */
export const localServerProblem = z.enum(['virtualization', 'download', 'digest', 'disk', 'health', 'crashloop', 'update']);
export const agentServiceState = z.strictObject({
  state: z.enum(['stopped', 'starting', 'running', 'failed']),
  login: z.enum(['signed-out', 'pending', 'signed-in']),
  /** Computer use needs the user's desktop session and the OS permissions. */
  computerUse: z.boolean(),
});
export const localServerStatus = z.strictObject({
  state: localServerState,
  resources: localResources,
  /** The local server's API once the core is healthy. */
  server: localServerUrl.nullable(),
  agent: agentServiceState,
  /** Restarts in a row since the last healthy check; the service gives up after three. */
  failures: counter,
  problem: localServerProblem.nullable(),
  checkedAt: timestamp.nullable(),
}).refine(status => status.state !== 'running' || status.server !== null, 'A running local server has an address')
  .refine(status => status.state !== 'failed' || status.problem !== null, 'A failure names its cause');

/** A secret the service keeps in the macOS keychain for the VM; the value never comes back. */
const secretValue = z.string().min(1).max(16_384).refine(value => !value.includes('\0'));
const call = { id: uuid };
export const localRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('hello'), ...call, protocol: z.literal(localProtocolVersion), app: semver }),
  z.strictObject({ type: z.literal('status'), ...call }),
  z.strictObject({ type: z.literal('enable'), ...call, resources: localResources, mirror: imageMirror.optional() }),
  /** erase also deletes the VM disk and the service's keychain items. */
  z.strictObject({ type: z.literal('disable'), ...call, erase: z.boolean() }),
  z.strictObject({ type: z.literal('resources'), ...call, resources: localResources }),
  /**
   * Issues a one-time enrollment code from the core in the VM. The desktop exchanges it for a device
   * token through the usual team enrollment, so the token is known only to the desktop and the core.
   */
  z.strictObject({ type: z.literal('pair'), ...call }),
  z.strictObject({ type: z.literal('secret.set'), ...call, name: secretName, value: secretValue }),
  z.strictObject({ type: z.literal('secret.delete'), ...call, name: secretName }),
  z.strictObject({ type: z.literal('secret.list'), ...call }),
  /** Starts codex login --device-auth for the agent service under the employee's own account. */
  z.strictObject({ type: z.literal('agent.login'), ...call }),
  z.strictObject({ type: z.literal('agent.logout'), ...call }),
]);
export const localErrorCode = z.enum(['protocol', 'busy', 'state', 'keychain', 'virtualization', 'internal']);
export const localResponse = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('hello'), ...call, protocol: z.literal(localProtocolVersion), version: semver }),
  z.strictObject({ type: z.literal('status'), ...call, status: localServerStatus }),
  /** Crosses only to the desktop core, which enrolls with the code and keeps the token in the keychain. */
  z.strictObject({ type: z.literal('paired'), ...call, server: localServerUrl, ca: companyCa, code: enrollmentCode }),
  z.strictObject({ type: z.literal('secrets'), ...call, names: z.array(secretName).max(256) }),
  z.strictObject({ type: z.literal('login'), ...call, url: z.url({ protocol: /^https$/ }).max(256),
    code: z.string().regex(/^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?$/), expiresAt: timestamp }),
  z.strictObject({ type: z.literal('ok'), ...call }),
  z.strictObject({ type: z.literal('error'), ...call, code: localErrorCode }),
]);

/** Polling from the local server instead of the relay (S6-06), per Sentry, GitLab or Jira connection. */
export const pollSchedule = z.strictObject({
  connection: referenceName,
  intervalSeconds: z.int().min(30).max(3600),
  /** How far back to look after sleep or a stop; older events are skipped and logged. */
  catchUpHours: z.int().min(0).max(168),
});
/** A source's own position, opaque to the core: an issue id, a timestamp or a page token. */
export const pollCursor = z.strictObject({
  connection: referenceName, scope: referenceName.or(z.string().regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/).max(255)),
  position: z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/), updatedAt: timestamp,
});

export type LocalResources = z.infer<typeof localResources>;
export type ImageMirror = z.infer<typeof imageMirror>;
export type LocalServerState = z.infer<typeof localServerState>;
export type LocalServerStatus = z.infer<typeof localServerStatus>;
export type AgentServiceState = z.infer<typeof agentServiceState>;
export type LocalRequest = z.infer<typeof localRequest>;
export type LocalResponse = z.infer<typeof localResponse>;
export type PollSchedule = z.infer<typeof pollSchedule>;
export type PollCursor = z.infer<typeof pollCursor>;

/** The desktop's own record of the local server: what to ask flow-local for. The token is a reference. */
export const localServerSettings = z.strictObject({
  resources: localResources, mirror: imageMirror.optional(),
});
export const defaultLocalServerSettings = localServerSettings.parse({ resources: defaultLocalResources });
export type LocalServerSettings = z.infer<typeof localServerSettings>;
