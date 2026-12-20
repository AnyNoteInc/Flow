import { expect, it } from 'vitest';
import { companyConnection, companyConnectionSave, connectionEndpoint, connectionSecretRefs, gitlabConnection, serviceConnection } from '../src/index.js';

const ref = (name: string, slot: string) => '${secret:company.' + name + '.' + slot + '}';
const limits = { timeoutSeconds: 20, maxResults: 200, maxRangeHours: 24, maxBytes: 1 << 20 };
const examples = [
  { kind: 'sentry', name: 's', origin: 'https://sentry.company.test/', organization: 'company', projects: ['api'], token: ref('s', 'token') },
  { kind: 'gitlab', name: 'g', origin: 'https://gitlab.company.test/', projects: ['a/b'], token: ref('g', 'token') },
  { kind: 'jira', name: 'j', origin: 'https://jira.company.test/', projects: ['PAY'], auth: { scheme: 'basic', user: 'svc', password: ref('j', 'password') } },
  { kind: 'exchange', name: 'e', ews: 'https://mail.company.test/EWS/Exchange.asmx', mailbox: 'me@company.test', auth: { scheme: 'negotiate' } },
  { kind: 'grafana', name: 'gr', origin: 'https://grafana.company.test/', token: ref('gr', 'token'), datasources: ['prom'], limits },
  { kind: 'elasticsearch', name: 'es', origin: 'https://es.company.test/', indices: ['logs-*'], limits, auth: { scheme: 'apiKey', key: ref('es', 'key') } },
  { kind: 'jaeger', name: 'ja', origin: 'https://jaeger.company.test/', services: [], limits },
  { kind: 'telegram', name: 't', apiId: 12345, apiHash: ref('t', 'apiHash'), chats: [] },
];

it('accepts every kind with the references Flow assigns, and nothing else', () => {
  for (const item of examples) {
    expect(companyConnection.safeParse(item).success, item.kind).toBe(true);
    for (const [slot, value] of Object.entries(connectionSecretRefs(serviceConnection.parse(item)))) {
      expect(value).toBe(ref(item.name, slot));
      const moved = JSON.parse(JSON.stringify(item).replace(value!, '${secret:openai}'));
      expect(serviceConnection.safeParse(moved).success).toBe(true);
      expect(companyConnection.safeParse(moved).success, item.kind).toBe(false);
    }
  }
  expect(connectionSecretRefs(serviceConnection.parse(examples[3]))).toEqual({});
  expect(connectionSecretRefs(serviceConnection.parse(examples[6]))).toEqual({});
});

it('takes only the secrets a connection uses, as single-line values', () => {
  const connection = examples[1];
  expect(companyConnectionSave.safeParse({ connection, expected: null, secrets: { token: 'glpat-1' } }).success).toBe(true);
  expect(companyConnectionSave.safeParse({ connection, expected: null, secrets: { key: 'x' } }).success).toBe(false);
  expect(companyConnectionSave.safeParse({ connection, expected: null, secrets: { token: '' } }).success).toBe(false);
  expect(companyConnectionSave.safeParse({ connection, expected: null, secrets: { token: 'a\rb' } }).success).toBe(false);
  expect(companyConnectionSave.safeParse({ connection, expected: 0, secrets: {} }).success).toBe(false);
});

it('treats the address and the CA as where a secret goes', () => {
  const gitlab = gitlabConnection.parse(examples[1]);
  expect(connectionEndpoint({ ...gitlab, projects: ['c/d'] })).toBe(connectionEndpoint(gitlab));
  expect(connectionEndpoint({ ...gitlab, origin: 'https://other.test/' })).not.toBe(connectionEndpoint(gitlab));
  expect(connectionEndpoint({ ...gitlab, ca: '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n' })).not.toBe(connectionEndpoint(gitlab));
});
