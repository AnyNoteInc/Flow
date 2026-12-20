import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { createServer as createPlain } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { companyHttp, safePath } from './company-http.js';

// A local HTTPS server with a throwaway certificate authority, made by openssl for this run only.
const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let dir = '';
let ca = '';
let server: Server;
let origin = '';
const seen: Array<{ method?: string; url?: string; authorization?: string; body: string }> = [];

beforeAll(async () => {
  if (!openssl) return;
  dir = mkdtempSync(join(tmpdir(), 'flow-http-'));
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Flow Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  writeFileSync(join(dir, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
  server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) }, (request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
      if (request.url?.startsWith('/gitlab/redirect')) { response.writeHead(302, { location: 'https://evil.example/' }); return response.end(); }
      if (request.url?.startsWith('/gitlab/large')) { response.writeHead(200, { 'content-type': 'application/json' }); return response.end('"' + 'x'.repeat(5000) + '"'); }
      if (request.url?.startsWith('/gitlab/slow')) return;
      response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json; charset=utf-8', 'x-total': '1' });
      response.end(JSON.stringify({ ok: true, echo: body ? JSON.parse(body) : null }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `https://127.0.0.1:${(server.address() as { port: number }).port}/gitlab/`;
});
afterAll(async () => {
  if (!openssl) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});
const token = async () => 'Bearer glpat-test-only';

it.skipIf(!openssl)('trusts the company authority, stays below the origin and sends the token only there', async () => {
  const http = companyHttp({ origin, ca, authorization: token });
  const response = await http({ path: 'api/v4/projects/payments%2Fbilling', query: [['per_page', '1'], ['q', 'a b']] });
  expect(response).toMatchObject({ status: 200, headers: { 'x-total': '1' }, body: { ok: true } });
  expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/gitlab/api/v4/projects/payments%2Fbilling?per_page=1&q=a+b', authorization: 'Bearer glpat-test-only' });
  const created = await http({ method: 'POST', path: 'api/v4/projects/1/merge_requests', query: [], body: { title: 'Привет' } });
  expect(created).toMatchObject({ status: 201, body: { echo: { title: 'Привет' } } });
});

it.skipIf(!openssl)('names what went wrong without following redirects or leaking the token', async () => {
  const count = seen.length;
  await expect(companyHttp({ origin, authorization: token })({ path: 'api/v4/version', query: [] })).rejects.toMatchObject({ kind: 'certificate' });
  const http = companyHttp({ origin, ca, authorization: token, maxBytes: 1000, timeoutMs: 300 });
  for (const path of ['../admin', 'https://evil.example/x', '/etc/passwd', 'api//v4', 'api/%2e%2e/x', 'api/./v4'])
    await expect(http({ path, query: [] }), path).rejects.toMatchObject({ kind: 'address' });
  expect(seen.length).toBe(count);
  await expect(http({ path: 'redirect', query: [] })).rejects.toMatchObject({ kind: 'address', status: 302 });
  await expect(http({ path: 'large', query: [] })).rejects.toMatchObject({ kind: 'incompatible' });
  await expect(http({ path: 'slow', query: [] })).rejects.toMatchObject({ kind: 'unreachable' });
  await expect(companyHttp({ origin, ca, authorization: async () => 'token with spaces' })({ path: 'x', query: [] }))
    .rejects.toMatchObject({ kind: 'credentials' });
  const closed = createPlain();
  await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
  const port = (closed.address() as { port: number }).port;
  await new Promise(resolve => closed.close(resolve));
  await expect(companyHttp({ origin: `https://127.0.0.1:${port}/`, ca, authorization: token })({ path: 'x', query: [] }))
    .rejects.toMatchObject({ kind: 'unreachable' });
  for (const error of await Promise.allSettled([http({ path: 'redirect', query: [] })]))
    expect(JSON.stringify(error)).not.toContain('glpat');
});

it('accepts only plain relative paths', () => {
  expect(['api/v4/projects/a%2Fb/merge_requests', 'rest/api/2/search', 'api/0/organizations/acme/issues/'].every(safePath)).toBe(true);
  expect(['', '/x', '../x', 'a/../b', 'a//b', 'http://x', 'a/%2E%2E/b', 'a b', 'a?b', 'a#b', 'a\\b'].some(safePath)).toBe(false);
});
