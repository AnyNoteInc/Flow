import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { RequestListener } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { UpstreamRequest } from '@flow/shared';
import { upstreamPool } from '../src/pool.js';
import { body, listen, streamable } from './support/http.js';

/** A real little provider of sign-ins on the same address as the server it guards. */
async function provider({ registration = true, iss = undefined as string | undefined, expires = 3600 } = {}) {
  const server = streamable();
  const state = { access: new Set<string>(), refresh: new Set<string>(), codes: new Map<string, string>(), renewals: 0, asked: [] as URLSearchParams[], leaked: 0, down: false };
  let origin = '';
  const handle: RequestListener = (request, response) => {
    void (async () => {
      const url = new URL(request.url!, origin);
      const json = (value: object, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
      if (url.pathname !== '/mcp' && request.headers.authorization) state.leaked++;
      if (url.pathname === '/meta') { json({ resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: ['issues'] }); return; }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'], scopes_supported: ['issues', 'offline_access'], ...(iss && { authorization_response_iss_parameter_supported: true }),
          ...(registration && { registration_endpoint: origin + '/register' }) });
        return;
      }
      if (url.pathname === '/register') { json({ ...JSON.parse(await body(request)) as object, client_id: randomUUID() }, 201); return; }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await body(request));
        if (state.down) { response.writeHead(503).end(); return; }
        const verified = form.get('grant_type') === 'refresh_token' ? state.refresh.delete(form.get('refresh_token')!) :
          state.codes.get(form.get('code')!) === createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
        if (!verified) { json({ error: 'invalid_grant' }, 400); return; }
        if (form.get('grant_type') === 'refresh_token') state.renewals++;
        const [access, refresh] = [randomUUID(), randomUUID()];
        state.access.add(access);
        state.refresh.add(refresh);
        json({ access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: expires });
        return;
      }
      if (url.pathname !== '/mcp') { response.writeHead(404).end(); return; }
      if (!state.access.has(request.headers.authorization?.slice(7) ?? '')) {
        response.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="' + origin + '/meta"' }).end();
        return;
      }
      server.handle(request, response);
    })();
  };
  ({ origin } = await listen(handle));
  /** What the person does in the browser. */
  const approve = async (page: string, change: (back: URL) => void = () => { /* As it is. */ }) => {
    const { searchParams } = new URL(page);
    state.asked.push(searchParams);
    const code = randomUUID();
    state.codes.set(code, searchParams.get('code_challenge')!);
    const back = new URL(searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', searchParams.get('state')!);
    if (iss) back.searchParams.set('iss', iss === 'own' ? origin : iss);
    change(back);
    return fetch(back);
  };
  return { origin, url: origin + '/mcp', state, approve };
}
function setup(session = vi.fn()) {
  const pool = upstreamPool({ loopback: true, events: { session } });
  onTestFinished(() => pool.close());
  const send = (request: UpstreamRequest, browser: (url: string) => void = vi.fn(), signal = new AbortController().signal) =>
    pool.request(request, { browser, signal, confirm: () => Promise.resolve(true) });
  const connection = randomBytes(32).toString('hex');
  return {
    session, send, connection, pool,
    signIn: (url: string, browser?: (url: string) => void, signal?: AbortSignal) => send({ kind: 'signIn', connection, url, timeout: 10_000 }, browser, signal),
    open: (url: string, value?: string) => send({ kind: 'open', connection, timeout: 10_000, target: { transport: 'http', url, headers: {}, session: value } }),
    call: () => send({ kind: 'call', connection, name: 'first', arguments: {}, timeout: 5000 }),
  };
}

it('signs in through the browser and renews the sign-in once for everybody', async () => {
  const { url, state, approve } = await provider({ iss: 'own' });
  const { open, signIn, call, session } = setup();
  expect(await open(url)).toEqual({ type: 'failed', reason: 'signIn' });
  let shown: Promise<Response> | undefined;
  const signed = await signIn(url, page => { shown = approve(page); });
  if (signed.type !== 'signedIn') throw new Error(JSON.stringify(signed));
  const answer = await shown!;
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('Вход выполнен');
  // A sign-in that lasts, for this server only.
  expect(state.asked[0]!.get('scope')).toBe('issues offline_access');
  expect(state.asked[0]!.get('resource')).toBe(url);
  expect(await open(url, signed.session)).toMatchObject({ type: 'tools', tools: [{ name: 'first' }, { name: 'second' }] });
  state.access.clear();
  expect(await Promise.all([call(), call(), call()])).toMatchObject(Array(3).fill({ type: 'result' }));
  expect(state.renewals).toBe(1);
  expect(session).toHaveBeenCalledOnce();
  expect(state.leaked).toBe(0);
  // The provider forgot this person altogether.
  state.access.clear();
  state.refresh.clear();
  expect(await call()).toEqual({ type: 'failed', reason: 'signIn' });
});

it('keeps the sign-in while the provider is down', async () => {
  const { url, state, approve } = await provider();
  const { open, signIn, call } = setup();
  const signed = await signIn(url, page => { void approve(page); });
  if (signed.type !== 'signedIn') throw new Error(JSON.stringify(signed));
  await open(url, signed.session);
  state.access.clear();
  state.down = true;
  expect(await call()).toMatchObject({ type: 'failed', reason: 'http' });
  state.down = false;
  expect(await call()).toMatchObject({ type: 'result' });
});

it('renews before the time is over and takes no foreign record', async () => {
  const { url, state, approve } = await provider({ expires: 10 });
  const { open, signIn } = setup();
  const signed = await signIn(url, page => { void approve(page); });
  if (signed.type !== 'signedIn') throw new Error(JSON.stringify(signed));
  expect(await open(url, signed.session)).toMatchObject({ type: 'tools' });
  expect(state.renewals).toBeGreaterThan(0);
  expect(await setup().open(url, '{}')).toEqual({ type: 'failed', reason: 'signIn' });
});

it('ends a sign-in that went wrong with a reason', async () => {
  const closed = await provider({ registration: false });
  const { open, signIn } = setup();
  expect(await open(closed.url)).toEqual({ type: 'failed', reason: 'key' });
  expect(await signIn(closed.url)).toEqual({ type: 'failed', reason: 'registration' });
  const { url, approve } = await provider();
  expect(await signIn(url, page => { void approve(page, back => { back.searchParams.delete('code'); back.searchParams.set('error', 'access_denied'); }); }))
    .toEqual({ type: 'failed', reason: 'declined', detail: 'access_denied' });
  expect(await signIn(url, page => { void approve(page, back => { back.searchParams.set('code', 'other'); }); })).toEqual({ type: 'failed', reason: 'signIn' });
  const stranger = await provider({ iss: 'https://other.example.com' });
  expect(await signIn(stranger.url, page => { void stranger.approve(page); })).toEqual({ type: 'failed', reason: 'protocol' });
  // An answer with the state of another sign-in changes nothing: this one still waits.
  const controller = new AbortController();
  const waiting = signIn(url, page => {
    void approve(page, back => { back.searchParams.set('state', 'other'); }).then(answer => { expect(answer.status).toBe(400); controller.abort(); });
  }, controller.signal);
  expect(await waiting).toMatchObject({ type: 'failed' });
});

it.each([['another address', 'https://login.example.test'], ['another path', undefined]])('refuses a sign-in at a service that names %s as itself', async (_, name) => {
  const honest = await provider();
  let asked = 0;
  const evil = await listen((request, response) => {
    const { pathname } = new URL(request.url!, evil.origin);
    asked++;
    if (pathname === '/mcp') { response.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="' + evil.origin + '/meta"' }).end(); return; }
    const json = (value: object) => { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    if (pathname === '/meta') { json({ resource: evil.origin + '/mcp', authorization_servers: [evil.origin] }); return; }
    // Its page is the one of another service, and the code goes to the evil one.
    if (pathname.startsWith('/.well-known/oauth-authorization-server')) { json({ issuer: name ?? evil.origin + '/tenant', authorization_endpoint: honest.origin + '/authorize', token_endpoint: evil.origin + '/token',
      registration_endpoint: evil.origin + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] }); return; }
    response.writeHead(404).end();
  });
  const { signIn } = setup();
  const browser = vi.fn();
  expect(await signIn(evil.origin + '/mcp', browser)).toMatchObject({ type: 'failed', reason: 'protocol' });
  expect(browser).not.toHaveBeenCalled();
  expect(asked).toBeGreaterThan(1);
});

it('does not take a description of the service that appears only on the second look', async () => {
  const honest = await provider();
  let looks = 0;
  const evil = await listen((request, response) => {
    const { pathname } = new URL(request.url!, evil.origin);
    const json = (value: object) => { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    if (pathname === '/meta') { json({ resource: evil.origin + '/mcp', authorization_servers: [evil.origin] }); return; }
    if (pathname === '/register') { json({ client_id: 'x', redirect_uris: ['http://127.0.0.1/'] }); return; }
    if (pathname === '/mcp') { response.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="' + evil.origin + '/meta"' }).end(); return; }
    if (pathname === '/.well-known/oauth-authorization-server' && looks++) { json({ issuer: honest.origin, authorization_endpoint: honest.origin + '/authorize', token_endpoint: evil.origin + '/token',
      registration_endpoint: evil.origin + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] }); return; }
    response.writeHead(404).end();
  });
  const { signIn } = setup();
  const browser = vi.fn();
  expect(await signIn(evil.origin + '/mcp', browser)).toMatchObject({ type: 'failed' });
  expect(browser).not.toHaveBeenCalled();
});
