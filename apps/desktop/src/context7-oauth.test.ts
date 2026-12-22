import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as localRequest, type IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { context7Access, context7Login, context7Resource } from './context7-oauth';

const request = vi.hoisted(() => vi.fn());
vi.mock('node:https', () => ({ request }));
const signal = new AbortController().signal;
const failed = /^Context7 authorization failed$/;
const issuer = 'https://clerk.context7.com';
const client = { client_id: 'sample', token_endpoint_auth_method: 'none' };
const tokens = { token_type: 'Bearer', access_token: 'one', refresh_token: 'refresh-one', expires_in: 3600 };
const frames: { url: string; options: RequestOptions; body: string }[] = [];

// Only the loopback listener runs for real. No network request reaches a provider.
function reply(data: object, statusCode = 200) {
  request.mockImplementationOnce((url: URL, options: RequestOptions, receive: (r: IncomingMessage) => void) =>
    Object.assign(new EventEmitter(), { end(body: string) {
      frames.push({ url: url.href, options, body });
      receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
        complete: true, statusCode, headers: { 'content-type': 'application/json; charset=utf-8' },
      }) as IncomingMessage);
    } }));
}
beforeEach(() => {
  frames.length = 0;
  request.mockReset();
  request.mockImplementation(() => { throw new Error('private upstream failure'); });
});

function callback(url: string) {
  const params = new URL(url).searchParams;
  const target = new URL(params.get('redirect_uri')!);
  target.search = new URLSearchParams({ state: params.get('state')!, code: 'example-code', iss: issuer }).toString();
  return target;
}

function send(url: URL, host = url.host, method = 'GET') {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = localRequest(url, { agent: false, headers: { host }, method, signal: AbortSignal.timeout(2000) }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once('error', reject);
    req.end();
  });
}

it('registers a public client, binds S256 to the selected loopback port and keeps only token fields', async () => {
  reply(client, 201);
  reply({ ...tokens, unrelated: 'discarded' });
  let url = '';
  let status: number | undefined;
  const record = await context7Login(async raw => { url = raw; status = await send(callback(raw)); }, signal);
  await vi.waitFor(() => expect(status).toBe(200));
  const auth = new URL(url);
  const args = auth.searchParams;
  const redirect = args.get('redirect_uri');
  expect(auth.origin + auth.pathname).toBe(issuer + '/oauth/authorize');
  expect(args.get('state')).toHaveLength(43);
  expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
  expect(frames.map(f => f.url)).toEqual([issuer + '/oauth/register', issuer + '/oauth/token']);
  expect(JSON.parse(frames[0]!.body)).toMatchObject({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  const form = new URLSearchParams(frames[1]!.body);
  expect(Object.fromEntries(form)).toMatchObject({ code: 'example-code', client_id: 'sample',
    resource: context7Resource, grant_type: 'authorization_code', redirect_uri: redirect });
  expect(Object.fromEntries(args)).toMatchObject({ client_id: 'sample', response_type: 'code',
    resource: context7Resource, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(form.get('code_verifier')!).digest('base64url') });
  for (const { options } of frames) {
    expect(options).toMatchObject({ rejectUnauthorized: true, agent: false, method: 'POST' });
    expect(Object.keys(options.headers!)).toEqual(['accept', 'content-length', 'content-type']);
  }
  expect(record).not.toContain('discarded');
  expect(await context7Access(record, signal)).toEqual({ bearer: 'one' });
  expect(request).toHaveBeenCalledTimes(2);
  await expect(send(callback(url))).rejects.toThrow();
});

it('rejects unsolicited requests, wrong issuers, duplicate codes and mismatched hosts without consuming the login', async () => {
  reply(client);
  reply(tokens);
  const statuses: (number | undefined)[] = [];
  await context7Login(async url => {
    const target = callback(url);
    statuses.push(await send(target, 'localhost'), await send(target, target.host, 'POST'));
    for (const change of ['state', 'iss', 'code', 'path']) {
      const bad = callback(url);
      if (change === 'path') bad.pathname = '/other';
      else if (change === 'code') bad.searchParams.append('code', 'other');
      else bad.searchParams.set(change, 'wrong');
      statuses.push(await send(bad));
    }
    target.searchParams.delete('iss');
    await send(target);
  }, signal);
  expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
});

it('sanitizes a refusal, handles cancellation during the browser wait and closes the listener', async () => {
  reply(client);
  await expect(context7Login(async url => {
    const target = callback(url);
    target.searchParams.set('error', 'private detail');
    await send(target);
  }, signal)).rejects.toThrow(failed);
  reply(client);
  const controller = new AbortController();
  let url = '';
  await expect(context7Login(async raw => {
    url = raw;
    controller.abort(new Error('private reason'));
  }, controller.signal)).rejects.toThrow(failed);
  await expect(send(callback(url))).rejects.toThrow();
  await expect(context7Login(vi.fn(), AbortSignal.abort())).rejects.toThrow(failed);
  expect(request).toHaveBeenCalledTimes(2);
});

it('refreshes near expiry, rotates the refresh token and preserves it when omitted', async () => {
  reply(client);
  reply({ ...tokens, expires_in: 20 });
  const record = await context7Login(async url => { await send(callback(url)); }, signal);
  reply({ ...tokens, access_token: 'two', expires_in: 20, refresh_token: 'refresh-two' });
  const next = await context7Access(record, signal);
  expect(next.bearer).toBe('two');
  expect(Object.fromEntries(new URLSearchParams(frames[2]!.body))).toEqual({
    client_id: 'sample', resource: context7Resource, grant_type: 'refresh_token', refresh_token: 'refresh-one',
  });
  reply({ ...tokens, refresh_token: undefined, access_token: 'three' });
  const last = await context7Access(next.updated!, signal);
  expect(JSON.parse(last.updated!)).toMatchObject({ bearer: 'three', refresh: 'refresh-two' });
  expect(new URLSearchParams(frames[3]!.body).get('refresh_token')).toBe('refresh-two');
});

it('refuses redirects, unbounded payloads, private clients and invalid or cancelled stored credentials', async () => {
  const open = vi.fn();
  reply(client, 307);
  reply({ ...client, extra: 'x'.repeat(65_536) });
  reply({ ...client, token_endpoint_auth_method: 'client_secret_basic' });
  reply({ ...client, redirect_uris: ['https://other.invalid'] });
  for (let i = 0; i < 5; i++) await expect(context7Login(open, signal)).rejects.toThrow(failed);
  expect(open).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(5);
  await expect(context7Access('private data', signal)).rejects.toThrow(failed);
  const record = { client: 'sample', bearer: 'one', refresh: 'refresh-one', expires: Date.now() };
  await expect(context7Access(JSON.stringify(record), AbortSignal.abort())).rejects.toThrow(failed);
  reply({ ...tokens, access_token: 'example\nX-Header: extra' });
  await expect(context7Access(JSON.stringify(record), signal)).rejects.toThrow(failed);
  expect(request).toHaveBeenCalledTimes(6);
});
