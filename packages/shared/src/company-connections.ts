import { z } from 'zod';
import { serviceConnection, type ServiceConnection } from './services.ts';
import { referenceName } from './workflows.ts';

// S6-17.1: company connections saved in the app. The document lives in flow.db without
// secrets; tokens and passwords live in the OS keychain under names the core gives them,
// so the renderer can neither read a secret nor point a connection at another one.

export const connectionSecretSlot = z.enum(['token', 'password', 'key', 'apiHash']);
export type ConnectionSecretSlot = z.infer<typeof connectionSecretSlot>;

export const connectionSecretName = (name: string, slot: ConnectionSecretSlot) => `company.${name}.${slot}`;
export const connectionSecretRef = (name: string, slot: ConnectionSecretSlot) => '${secret:' + connectionSecretName(name, slot) + '}';

/** The secrets a connection uses, by slot, read from its own fields. */
export function connectionSecretRefs(connection: ServiceConnection): Partial<Record<ConnectionSecretSlot, string>> {
  switch (connection.kind) {
    case 'sentry': case 'gitlab': case 'grafana': return { token: connection.token };
    case 'jaeger': return connection.token ? { token: connection.token } : {};
    case 'jira': return connection.auth.scheme === 'bearer' ? { token: connection.auth.token } : { password: connection.auth.password };
    case 'exchange': return connection.auth.scheme === 'negotiate' ? {} : { password: connection.auth.password };
    case 'elasticsearch': return connection.auth.scheme === 'apiKey' ? { key: connection.auth.key } : { password: connection.auth.password };
    case 'telegram': return { apiHash: connection.apiHash };
  }
}

/** Where a connection sends its credentials: a changed address or CA asks for every secret again. */
export function connectionEndpoint(connection: ServiceConnection) {
  if (connection.kind === 'telegram') return 'telegram';
  if (connection.kind === 'exchange') return JSON.stringify([connection.kind, connection.ews]);
  return JSON.stringify([connection.kind, connection.origin, connection.ca ?? null]);
}

/** Systems the app polls or signs in to: one connection of each. */
export const singleConnectionKinds = ['sentry', 'gitlab', 'jira', 'exchange', 'telegram'] as const;

/** What a poll reads: another server or other projects start the cursor over. */
export function pollingIdentity(connection: ServiceConnection) {
  if (connection.kind !== 'sentry' && connection.kind !== 'gitlab' && connection.kind !== 'jira') return undefined;
  return JSON.stringify([connection.kind, connection.origin, connection.kind === 'sentry' ? connection.organization : null, connection.projects]);
}

/** A saved connection: every secret reference is the canonical one for its name and slot. */
export const companyConnection = serviceConnection.superRefine((value, context) => {
  for (const [slot, ref] of Object.entries(connectionSecretRefs(value)) as [ConnectionSecretSlot, string][]) {
    if (ref !== connectionSecretRef(value.name, slot)) {
      context.addIssue({ code: 'custom', message: 'Secret references are assigned by Flow', path: [slot] });
    }
  }
});

/** A secret value travels once, renderer to core, and is never returned. */
export const connectionSecretValue = z.string().min(1).max(16_384).refine(value => !/\p{Cc}/u.test(value), 'No control characters');

export const companyConnectionSave = z.strictObject({
  connection: companyConnection,
  /** The revision the editor started from; null for a new connection. */
  expected: z.int().positive().nullable(),
  secrets: z.strictObject({
    token: connectionSecretValue.optional(), password: connectionSecretValue.optional(),
    key: connectionSecretValue.optional(), apiHash: connectionSecretValue.optional(),
  }),
}).superRefine((value, context) => {
  const used = connectionSecretRefs(value.connection);
  for (const slot of Object.keys(value.secrets) as ConnectionSecretSlot[]) {
    if (!(slot in used)) context.addIssue({ code: 'custom', message: 'Unused secret', path: ['secrets', slot] });
  }
});

export const companyConnectionView = z.strictObject({
  connection: companyConnection, revision: z.int().positive(), updatedAt: z.iso.datetime({ offset: true }),
});
export const companyConnectionList = z.array(companyConnectionView).max(64);
export const companyConnectionProblem = z.enum([
  // Someone else saved or removed it meanwhile.
  'stale',
  // A new secret slot, a new address or a new CA needs every secret entered again.
  'secretRequired',
  // The name belongs to a connection of another kind.
  'nameTaken',
  // Sentry, GitLab, Jira, Exchange and Telegram have one connection each: the app polls or signs in to it.
  'kindTaken',
  'limit',
  // The OS keychain refused or is unavailable.
  'keychain',
  // The new address is saved, but the keychain refused its secret.
  'secretLost',
]);
export const companyConnectionSaveResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), item: companyConnectionView }),
  z.strictObject({ ok: z.literal(false), problem: companyConnectionProblem }),
]);
export const companyConnectionRemove = z.strictObject({ name: referenceName, expected: z.int().positive() });
export const companyConnectionRemoveResult = z.discriminatedUnion('ok', [
  /** `session: 'left'`: Telegram did not confirm the end of its session, so it is still listed on the person's devices. */
  z.strictObject({ ok: z.literal(true), session: z.literal('left').optional() }),
  z.strictObject({ ok: z.literal(false), problem: z.enum(['stale', 'keychain']) }),
]);

export type CompanyConnectionSave = z.infer<typeof companyConnectionSave>;
export type CompanyConnectionView = z.infer<typeof companyConnectionView>;
export type CompanyConnectionProblem = z.infer<typeof companyConnectionProblem>;
export type CompanyConnectionSaveResult = z.infer<typeof companyConnectionSaveResult>;
export type CompanyConnectionRemove = z.infer<typeof companyConnectionRemove>;
