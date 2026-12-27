// S8-03, S8-04: connections «Поток» no longer has. An old profile still has their rows in flow.db and their secrets in the
// keychain of the OS, under names made of the connection's name and one of these slots. The core clears both once at start.
export const retiredConnections = {
  exchange: ['password'], telegram: ['apiHash'],
  sentry: ['token'], gitlab: ['token'], jira: ['token', 'password'],
  grafana: ['token'], elasticsearch: ['key', 'password'], jaeger: ['token'],
} as const;
export type RetiredKind = keyof typeof retiredConnections;

export const connectionSecretName = (name: string, slot: typeof retiredConnections[RetiredKind][number]) => `company.${name}.${slot}`;
