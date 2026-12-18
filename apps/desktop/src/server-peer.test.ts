import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRedactor } from '@flow/logging';
import { serverSnapshot, type UpstreamRequest } from '@flow/shared';
import { serverPeer } from './server-peer';

it('resolves only the reviewed credential at use time, discards echoes and never changes the shared log filter', async () => {
  const server = serverSnapshot.parse({
    origin: { kind: 'user' }, name: 'docs', transport: 'https', target: 'https://search.invalid/mcp', args: [],
    scripts: [], environment: [], credentials: '${secret:flow-demo}', requested: null, disabled: [], roles: ['chat'],
    ask: [], projects: [], workflows: [],
  });
  const redactor = createRedactor();
  const before = redactor.revision();
  const secret = randomUUID();
  const read = vi.fn(async (ref: unknown, allowed: ReadonlySet<string>) => {
    expect(ref).toEqual('${secret:flow-demo}');
    expect([...allowed]).toEqual(['flow-demo']);
    return secret;
  });
  let echo = false;
  const publish = vi.fn(async (data: UpstreamRequest) => {
    expect(data.credential).toEqual(secret);
    return { type: 'inventory' as const, names: [echo ? secret : 'search'] };
  });
  const connector = serverPeer(publish, redactor, { resolve: read });
  const request = () => connector.discover(server, new AbortController().signal, () => {});
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) expect(await request()).toEqual(['search']);
  echo = true;
  await expect(request()).rejects.toThrow('Sensitive result');
  expect(redactor.revision()).toBe(before);
  expect(redactor.containsSecret(secret)).toBe(false);
  await expect(connector.discover(server, new AbortController().signal, () => { throw new Error('Revoked'); })).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(5);
  expect(publish).toHaveBeenCalledTimes(5);
});

it('rechecks permission after an asynchronous vault operation', async () => {
  const post = vi.fn();
  let expired = false;
  const connector = serverPeer(post, createRedactor(), { resolve: async () => { expired = true; return randomUUID(); } });
  const record = serverSnapshot.parse({ name: 'docs', origin: { kind: 'user' }, transport: 'https',
    target: 'https://search.invalid/mcp', args: [], scripts: [], environment: [], credentials: '${secret:flow-demo}',
    requested: null, disabled: [], roles: ['chat'], ask: [], projects: [], workflows: [] });
  await expect(connector.discover(record, new AbortController().signal, () => { if (expired) throw new Error('Expired'); }))
    .rejects.toThrow('Expired');
  expect(post).not.toHaveBeenCalled();
});
