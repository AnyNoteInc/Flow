import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { teamRequest } from './team-client.js';

const token = 'flt_' + 'a'.repeat(43);
let server: Server;
let origin: string;
let cert: string;
const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];

beforeAll(async () => {
  // Through cat: on Linux Node gives a child sockets, and those cannot be opened as /dev/stdout.
  const pem = execFileSync('sh', ['-c', 'openssl "$@" | cat', 'sh', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const block = (kind: string) => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))![0];
  cert = block('CERTIFICATE');
  server = createServer({ key: block('PRIVATE KEY'), cert }, (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; }).on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (req.url === '/v1/broken') { res.end('{not json'); return; }
      if (req.headers.authorization !== 'Bearer ' + token && req.url !== '/v1/enroll') { res.statusCode = 401; res.end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

it('reaches the team core over TLS with the stand authority and the device token', async () => {
  const answer = await teamRequest({ type: 'team.inbox', id: randomUUID(), server: origin, ca: cert, token, after: 7, waitSeconds: 0 });
  expect(answer).toMatchObject({ type: 'team.reply', status: 200, body: { ok: true, url: '/v1/inbox?after=7&wait=0' } });
  const decision = { server: randomUUID(), decision: { id: randomUUID(), version: 1, digest: 'a'.repeat(64), decision: 'approve' as const } };
  await teamRequest({ type: 'team.decide', id: randomUUID(), server: origin, ca: cert, token, decision });
  expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/inbox/decisions', auth: 'Bearer ' + token });
  expect(JSON.parse(seen.at(-1)!.body)).toEqual(decision);
  await teamRequest({ type: 'team.enroll', id: randomUUID(), server: origin, ca: cert,
    enroll: { protocol: 1, code: 'ABCD-EFGH-JKMN-PQRS', device: 'MacBook', platform: 'darwin', appVersion: '0.5.0' } });
  expect(seen.at(-1)).toMatchObject({ url: '/v1/enroll', auth: undefined });
  // S5-15: relay events through the core, with the device token and no consumer of the desktop's choosing.
  const pull = { protocol: 1 as const, after: 3, limit: 50, waitSeconds: 0 };
  await teamRequest({ type: 'team.relay.pull', id: randomUUID(), server: origin, ca: cert, token, pull });
  expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/relay/pull', auth: 'Bearer ' + token });
  expect(JSON.parse(seen.at(-1)!.body)).toEqual(pull);
  await teamRequest({ type: 'team.relay.ack', id: randomUUID(), server: origin, ca: cert, token, ack: { protocol: 1, through: 4 } });
  expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/relay/ack', body: '{"protocol":1,"through":4}' });
  expect(await teamRequest({ type: 'team.me', id: randomUUID(), server: origin, ca: cert, token: 'flt_' + 'b'.repeat(43) }))
    .toMatchObject({ type: 'team.reply', status: 401, body: null });
});

it('refuses a server outside the trusted authorities and reports only a reason', async () => {
  const id = randomUUID();
  const answer = await teamRequest({ type: 'team.me', id, server: origin, ca: null, token });
  expect(answer).toEqual({ type: 'team.error', id, reason: 'untrusted' });
  expect(JSON.stringify(answer)).not.toContain(token);
  const broken = await teamRequest({ type: 'team.me', id, server: origin, ca: cert, token },
    async () => ({ status: 200, text: '{not json' }));
  expect(broken).toEqual({ type: 'team.error', id, reason: 'invalid' });
  const closed = await teamRequest({ type: 'team.me', id, server: 'https://127.0.0.1:1/', ca: cert, token });
  expect(closed).toEqual({ type: 'team.error', id, reason: 'unreachable' });
});

it('trusts the stand authority only for a loopback server and bounds the whole exchange', async () => {
  const seenOptions: { ca?: unknown; signal?: unknown }[] = [];
  const transport = async (_url: URL, options: { ca?: unknown; signal?: unknown }) => {
    seenOptions.push(options);
    return { status: 200, text: '{}' };
  };
  await teamRequest({ type: 'team.me', id: randomUUID(), server: 'https://team.example/', ca: cert, token }, transport);
  await teamRequest({ type: 'team.me', id: randomUUID(), server: origin, ca: cert, token }, transport);
  expect(seenOptions[0]!.ca).not.toContain(cert);
  expect(seenOptions[1]!.ca).toContain(cert);
  expect(seenOptions.every(options => options.signal instanceof AbortSignal)).toBe(true);
});
