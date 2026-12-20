import { z } from 'zod';
import { secretRef } from './files.ts';

// Team mode (S5-01): a headless team core, n8n in queue mode, a relay and agent hosts.
// These are wire schemas only. Each side validates what it receives.

/** Bumped on any incompatible change of the team core, relay or agent host protocol. */
export const teamProtocolVersion = 1;

const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const counter = z.int().nonnegative();
const label = z.string().trim().min(1).max(128);
const semver = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/);

/** local: the stage 6 local server, a VM on this laptop that the desktop reaches as a one-user team server. */
export const deploymentMode = z.enum(['solo', 'team', 'local']);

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
  /** The enrolled device: its id, the server's id (cards are kept per server) and the token reference. */
  device: z.strictObject({ id: uuid, server: uuid, credential: secretRef }).nullable(),
  /** Relay events for personal workflows come through the team core as device-<id> (S5-15). */
  relayEvents: z.boolean().optional(),
}).refine(value => value.mode === 'solo' || (value.server !== null && value.device !== null),
  'Team mode needs an enrolled device')
  .refine(value => value.mode !== 'local' || (value.server !== null && new URL(value.server).hostname === '127.0.0.1'),
    'The local server listens on 127.0.0.1 only');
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
/** untrusted: the server's certificate is not trusted by the system or the stand authority. */
/** n8n workers in queue mode and agent machines with their slots (S5-10). */
const teamEngine = z.strictObject({ workers: counter, slots: usage });
const teamAgents = z.strictObject({ hosts: counter, online: counter, slots: usage }).refine(a => a.online <= a.hosts);
export const teamConnection = z.enum(['solo', 'connecting', 'online', 'unreachable', 'untrusted', 'unauthorized', 'incompatible']);
export const teamStatus = z.strictObject({
  state: teamConnection,
  server: teamServerUrl.nullable(),
  user: teamUser.nullable(),
  checkedAt: timestamp.nullable(),
  version: semver.nullable(),
  engine: teamEngine.nullable(),
  agents: teamAgents.nullable(),
}).refine(status => status.state === 'solo'
  ? status.server === null && status.user === null && status.engine === null && status.agents === null
  : status.server !== null)
  .refine(status => status.state !== 'online' || (status.user !== null && status.version !== null && status.checkedAt !== null));
export type TeamStatus = z.infer<typeof teamStatus>;

/** What a team approval shows: the report of the agent step before it, as data (S5-08). */
export const teamApprovalContent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('report'), workflow: z.string().min(1).max(64), step: z.string().min(1).max(100), report: z.string().min(1).max(4096) }),
]);
export type TeamApprovalContent = z.infer<typeof teamApprovalContent>;

/** What the team core answers an enrolled device (GET /v1/me). */
export const teamMe = z.object({
  protocol: z.literal(teamProtocolVersion), server: uuid, version: semver, user: teamUser, deviceId: uuid,
});
export type TeamMe = z.infer<typeof teamMe>;
/**
 * The deployment mode as the renderer sees it. The device token never crosses the bridge:
 * only whether this desktop is enrolled.
 */
export const deploymentView = z.strictObject({
  mode: deploymentMode, server: teamServerUrl.nullable(), enrolled: z.boolean(), status: teamStatus,
  /** Whether relay events for personal workflows are pulled through the team core (S5-15). */
  relayEvents: z.boolean().optional(),
  /** Why the last enrollment failed: the code, the certificate, the address or the protocol. */
  problem: z.enum(['code', 'untrusted', 'unreachable', 'incompatible']).nullable(),
});
export type DeploymentView = z.infer<typeof deploymentView>;
export const teamEnrollInput = z.strictObject({ server: teamServerUrl, code: enrollmentCode });
export type DeploymentMode = z.infer<typeof deploymentMode>;
export type TeamEnrollInput = z.infer<typeof teamEnrollInput>;

// Agent hosts are named in the team core's configuration; the desktop shows the name.
export const agentHostId = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
/** A run of a team workflow as the team core reports it (S5-10). The phase follows n8n. */
export const teamRunPhase = z.enum(['running', 'waiting', 'completed', 'failed', 'interrupted', 'cancelled']);
export const teamRun = z.strictObject({
  id: uuid, workflowId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), name: z.string().min(1).max(100), revision: z.int().positive(),
  phase: teamRunPhase, createdAt: timestamp, finishedAt: timestamp.nullable(),
  /** The last agent step and the machine it ran on; the card when the run waits for a decision. */
  step: z.string().min(1).max(100).nullable(), host: agentHostId.nullable(), card: uuid.nullable(),
}).refine(run => (run.finishedAt === null) === (run.phase === 'running' || run.phase === 'waiting'));
const teamTotals = z.strictObject({ running: counter, waiting: counter, completed: counter, failed: counter, interrupted: counter, cancelled: counter });
/**
 * What the team core shows one user: the server's slots and the runs of the workflows that user
 * published. Totals cover the last 24 hours; the list holds the latest runs.
 */
export const teamOverview = z.strictObject({
  server: uuid, checkedAt: timestamp,
  engine: teamEngine.nullable(), agents: teamAgents.nullable(),
  runs: z.array(teamRun).max(100), totals: teamTotals,
});
export type TeamRunPhase = z.infer<typeof teamRunPhase>;
export type TeamRun = z.infer<typeof teamRun>;
export type TeamOverview = z.infer<typeof teamOverview>;
