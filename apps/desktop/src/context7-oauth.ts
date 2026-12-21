import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { request } from 'node:https';
import * as tls from 'node:tls';
import { guardedLookup } from './mcp-https';

// Pin both the protected resource and its issuer. An MCP response or an
// imported server declaration must never choose where a credential is sent.
export const context7Resource = 'https://mcp.context7.com/mcp/oauth';
const issuer = 'https://clerk.context7.com';
const scope = 'profile email offline_access';
const callback = '/oauth/callback';
const failed = () => new Error('Context7 authorization failed');
type Data = Record<string, unknown>;
const object = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const value = (v: unknown): v is string => typeof v === 'string' && /^[!-~]{1,4096}$/.test(v);

async function post(operation: 'register' | 'token', body: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const system = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [];
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(new URL(issuer + '/oauth/' + operation), {
      method: 'POST', agent: false, lookup: guardedLookup, minVersion: 'TLSv1.2', rejectUnauthorized: true,
      ca: [...tls.rootCertificates, ...system], signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: { accept: 'application/json', 'content-length': Buffer.byteLength(body),
        'content-type': operation === 'register' ? 'application/json' : 'application/x-www-form-urlencoded' },
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  try {
    if ((response.statusCode !== 200 && !(operation === 'register' && response.statusCode === 201)) ||
        response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw failed();
    const chunks: Buffer[] = [];
    let remaining = 64 * 1024;
    for await (const chunk of response) {
      remaining -= chunk.length;
      if (remaining < 0) throw failed();
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    if (!response.complete) throw failed();
    const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!object(result) || 'error' in result) throw failed();
    return result;
  } finally { response.destroy(); }
}

async function authorize(open: (url: string) => Promise<void>, verifier: string, signal: AbortSignal) {
  const state = randomBytes(32).toString('base64url');
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000, maxHeaderSize: 8192 });
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<{ client: string; redirect: string; code: string }>((resolve, reject) => {
      signal.throwIfAborted();
      cancel = () => reject(failed());
      signal.addEventListener('abort', cancel, { once: true });
      server.once('error', reject);
      async function start() {
        const address = server.address();
        if (!address || typeof address === 'string') throw failed();
        const host = '127.0.0.1:' + address.port;
        const redirect = 'http://' + host + callback;
        const registration = await post('register', JSON.stringify({
          client_name: 'Flow Desktop', token_endpoint_auth_method: 'none', redirect_uris: [redirect],
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope,
        }), signal);
        const client = registration.client_id;
        if (!value(client) || (registration.token_endpoint_auth_method ?? 'none') !== 'none' ||
            (registration.redirect_uris !== undefined && (!Array.isArray(registration.redirect_uris) ||
              registration.redirect_uris.length !== 1 || registration.redirect_uris[0] !== redirect))) throw failed();
        let consumed = false;
        server.on('request', (req, res) => {
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.setHeader('cache-control', 'no-store');
          res.setHeader('referrer-policy', 'no-referrer');
          res.setHeader('connection', 'close');
          const query = new URLSearchParams(req.url?.slice(callback.length + 1));
          if (consumed || signal.aborted || req.method !== 'GET' || req.headersDistinct.host?.length !== 1 ||
              req.headers.host !== host || !req.url?.startsWith(callback + '?') || req.url.includes('#') ||
              query.get('state') !== state || new Set(query.keys()).size !== query.size ||
              (query.has('iss') && query.get('iss') !== issuer)) {
            res.writeHead(400).end();
            return;
          }
          consumed = true;
          const code = query.get('code');
          if (query.has('error') || !value(code)) {
            res.writeHead(400).end('Вход не выполнен. Вернитесь в «Поток».');
            reject(failed());
            return;
          }
          res.end('Вернитесь в «Поток», чтобы проверить подключение Context7.');
          resolve({ client, redirect, code });
        });
        const params = new URLSearchParams({
          client_id: client, redirect_uri: redirect, response_type: 'code', scope, state, resource: context7Resource,
          code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        });
        signal.throwIfAborted();
        await open(issuer + '/oauth/authorize?' + params);
      }
      server.listen({ host: '127.0.0.1', port: 0, signal }, () => { void start().catch(reject); });
    });
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    server.close();
    server.closeAllConnections();
  }
}

function credentials(record: unknown) {
  if (!object(record) || !value(record.client) || !value(record.bearer) || !/^[a-zA-Z0-9._~+/-]+=*$/.test(record.bearer) ||
      typeof record.expires !== 'number' || !Number.isSafeInteger(record.expires) ||
      (record.refresh !== undefined && !value(record.refresh))) throw failed();
  return { client: record.client, bearer: record.bearer, refresh: record.refresh, expires: record.expires };
}

async function exchange(client: string, grant: Record<string, string>, signal: AbortSignal) {
  const start = Date.now();
  const form = new URLSearchParams({ client_id: client, resource: context7Resource, ...grant });
  const result = await post('token', form.toString(), signal);
  const seconds = result.expires_in;
  if (typeof seconds !== 'number' || seconds <= 0 || !Number.isSafeInteger(seconds) ||
      typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer') throw failed();
  return credentials({ client, bearer: result.access_token, refresh: result.refresh_token ?? grant.refresh_token,
    expires: start + seconds * 1000 });
}

// The serialized record belongs only in the main process's owner-bound vault.
export async function context7Login(open: (url: string) => Promise<void>, signal: AbortSignal): Promise<string> {
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    const verifier = randomBytes(32).toString('base64url');
    const { client, redirect, code } = await authorize(open, verifier, deadline);
    return JSON.stringify(await exchange(client, {
      grant_type: 'authorization_code', redirect_uri: redirect, code, code_verifier: verifier,
    }, deadline));
  } catch { throw failed(); }
}

export async function context7Access(record: string, signal: AbortSignal): Promise<{ bearer: string; updated?: string }> {
  try {
    signal.throwIfAborted();
    const { client, bearer, refresh, expires } = credentials(JSON.parse(record));
    if (expires > Date.now() + 60_000) return { bearer };
    if (!refresh) throw failed();
    const next = await exchange(client, { grant_type: 'refresh_token', refresh_token: refresh }, signal);
    return { bearer: next.bearer, updated: JSON.stringify(next) };
  } catch { throw failed(); }
}
