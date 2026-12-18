import { expect, it } from 'vitest';
import { createRedactor } from '../src/redact.js';

it('covers userinfo to the last authority delimiter and punctuation in bearer credentials', () => {
  const redact = createRedactor();
  const sample = 'postgres://admin:p@ssword@host/path@target';
  expect(redact.text(sample)).toBe('postgres://[скрыто]@host/path@target');
  expect(redact.containsSecret(sample)).toBe(true);
  for (const value of [
    'Basic dTpw,', 'Bearer%20synthetic', 'password%3Dtail', 'Bearer head:middle!tail', 'bearer prefix!tail', 'Basic dTpw', 'Authorization: Basic dGVzdA==',
    'https://example.invalid/items%3Faccess_token%3Dtail',
    'redirect=%26api-key%3dtail', 'url%3Faccess%5Ftoken%3Dtail',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\n\ntail\n-----END PGP PRIVATE KEY BLOCK-----',
    '-----BEGIN PRIVATE KEY-----\ntail', 'access-key=tail', 'x-flow-node: tail',
    'const chain: string; password: "tail"', 'token: string; password="tail"',
  ]) {
    expect(redact.containsSecret(value)).toBe(true);
    expect(redact.text(value)).toContain('[скрыто]');
    expect(redact.text(value)).not.toContain('tail');
  }
});

it('protects JSON escaped, URL encoded and literal forms even in nested values and object keys', () => {
  const redact = createRedactor();
  const value = 'test"complex\\end\nsecond';
  redact.protect(value);
  for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) {
    expect(redact.containsSecret(form)).toBe(true);
    expect(redact.text('begin ' + form + ' end')).toBe('begin [скрыто] end');
    expect(redact.clean({ [form]: [form] })).toEqual({ '[скрыто]': ['[скрыто]'] });
  }
  redact.protect('test:case');
  expect(redact.text('test%3acase')).toBe('[скрыто]');
  expect(redact.containsSecret('test%3acase')).toBe(true);
  for (const key of ['signature', 'access_key', 'access-key', 'accessKey', 'dsn', 'DATABASE_URL', 'pg_url', 'x-flow-node', 'x-flow-engine', 'x-flow-proof']) {
    expect(redact.clean({ nested: { [key]: 'tail' } })).toEqual({ nested: { [key]: '[скрыто]' } });
    expect(redact.text(JSON.stringify({ [key]: 'tail' }))).not.toContain('tail');
  }
});

it('distinguishes normal prose and type declarations from secret values', () => {
  const redact = createRedactor();
  for (const safe of ['a basic test', 'basic auth', 'Basic authentication', 'Basic documentation',
    'token: string;', 'password: string;', '+ token: string; password: string;',
    'export interface Input { token: string; password: string; }', 'const retry = 5;']) {
    expect(redact.containsSecret(safe)).toBe(false);
    expect(redact.text(safe)).toBe(safe);
  }
  expect(redact.containsSecret('Long ordinary text. '.repeat(500))).toBe(false);
  expect(redact.text('Long ordinary text. '.repeat(500))).toBe('[скрыто]');
  expect(redact.containsSecret('token: undefined;')).toBe(false);
  expect(redact.text('token: undefined;')).toContain('[скрыто]');
});
