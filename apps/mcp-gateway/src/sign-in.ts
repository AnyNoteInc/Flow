import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import {
  auth, discoverOAuthServerInfo, extractWWWAuthenticateParams, refreshAuthorization, type OAuthClientProvider, type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { ConnectionError, type ServerNetwork } from './network.js';

/** A sign-in through the browser (S8-06). The core keeps it in the keychain as one text and never looks inside. */
type Session = { client: OAuthClientInformationMixed; tokens: OAuthTokens; found: OAuthDiscoveryState; until?: number };
const clientInfo = { name: 'Flow', version: '0.1.0' };
export const initialize = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo };
type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

const until = ({ expires_in: seconds }: OAuthTokens) => seconds ? { until: Date.now() + seconds * 1000 } : {};
function parseSession(text: string): Session {
  try {
    const session = JSON.parse(text) as Session;
    if (typeof session.tokens.access_token === 'string' && session.client.client_id && session.found.authorizationServerUrl) return session;
  } catch { /* As good as none. */ }
  throw new ConnectionError('signIn');
}

/** Keys and the sign-in go to the server itself and to nobody else it names. */
export function serverFetch(network: ServerNetwork, address: string, headers: Record<string, string>, text?: string, renewed?: (session: string) => void): Fetch {
  const { origin } = new URL(address);
  let session = text === undefined ? undefined : parseSession(text);
  let renewing: Promise<void> | undefined;
  /** One renewal for everybody who waits: the provider may accept the old token only once. */
  function renew(known: Session) {
    if (session !== known) return Promise.resolve();
    return renewing ??= (async () => {
      const { client, tokens, found } = known;
      if (!tokens.refresh_token) throw new ConnectionError('signIn');
      try {
        const next = await refreshAuthorization(found.authorizationServerUrl, { metadata: found.authorizationServerMetadata, clientInformation: client,
          refreshToken: tokens.refresh_token, resource: found.resourceMetadata?.resource, fetchFn: network.fetch });
        session = { client, found, tokens: next, ...until(next) };
        renewed?.(JSON.stringify(session));
      } catch (error) {
        if (error instanceof ConnectionError) throw error;
        const later = !(error instanceof OAuthError) || [ServerError, TemporarilyUnavailableError, TooManyRequestsError].some(kind => error instanceof kind);
        throw new ConnectionError(later ? 'http' : 'signIn');
      }
    })().finally(() => { renewing = undefined; });
  }
  return async (input, init = {}) => {
    if (new URL(input).origin !== origin) return network.fetch(input, init);
    if (session?.until && session.until < Date.now() + 30_000 && session.tokens.refresh_token) await renew(session);
    const send = () => {
      const all = new Headers(init.headers);
      for (const [name, value] of Object.entries(headers)) all.set(name, value);
      if (session) all.set('authorization', 'Bearer ' + session.tokens.access_token);
      return network.fetch(input, { ...init, headers: all });
    };
    const used = session;
    const answer = await send();
    if (answer.status !== 401 || !used) return answer;
    await answer.body?.cancel();
    await renew(used);
    return send();
  };
}

const probe = (network: ServerNetwork, url: string, signal: AbortSignal) => network.fetch(url, {
  method: 'POST', signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: initialize }),
});
const plain = (address: string | URL) => String(address).replace(/\/$/, '');
async function discover(network: ServerNetwork, url: string, signal: AbortSignal) {
  const answer = await probe(network, url, signal);
  await answer.body?.cancel();
  const { resourceMetadataUrl, scope } = answer.status === 401 ? extractWWWAuthenticateParams(answer) : {};
  const found: OAuthDiscoveryState = { ...await discoverOAuthServerInfo(url, { resourceMetadataUrl, fetchFn: network.fetch }),
    ...(resourceMetadataUrl && { resourceMetadataUrl: String(resourceMetadataUrl) }) };
  // Whoever names another service as itself would show its page and get its code. Without a description the library would
  // look for one again, unchecked.
  const { authorizationServerMetadata: metadata, authorizationServerUrl: service } = found;
  if (metadata && plain(metadata.issuer) !== plain(service)) throw new ConnectionError('protocol');
  return { found, scope, metadata };
}
/** What an address that refused us wants: a sign-in through the browser or a key. */
export async function wanted(network: ServerNetwork, url: string, signal: AbortSignal): Promise<'signIn' | 'key'> {
  try {
    const { found } = await discover(network, url, signal);
    return found.authorizationServerMetadata?.registration_endpoint ? 'signIn' : 'key';
  } catch { return 'key'; }
}

const page = (title: string, text: string) => '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
  '<title>Поток</title><style>body{font:16px/1.5 system-ui;max-width:32rem;margin:20vh auto;padding:0 24px;color-scheme:light dark}</style>' +
  '<h1>' + title + '</h1><p>' + text;
function show(response: ServerResponse, status: number, title: string, text: string) {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }).end(page(title, text));
}
type Returned = { code: string; response: ServerResponse };
/** Waits for the browser on this computer only, and only with the state of this sign-in. */
async function callback(state: string, issuer: () => { value?: string; required?: boolean }) {
  let done!: { resolve: (value: Returned) => void; reject: (error: Error) => void };
  const result = new Promise<Returned>((resolve, reject) => { done = { resolve, reject }; });
  result.catch(() => { /* May end before anybody waits. */ });
  let host = '';
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://' + host);
    const get = (name: string) => url.searchParams.get(name);
    if (request.headers.host !== host || request.method !== 'GET' || url.pathname !== '/oauth/callback') { response.writeHead(404).end(); return; }
    if (get('state') !== state) { show(response, 400, 'Эта страница устарела', 'Начните вход в «Потоке» ещё раз.'); return; }
    const { value, required } = issuer();
    const code = get('code');
    const error = get('error');
    if (get('iss') === null ? required : value !== undefined && get('iss') !== value) {
      show(response, 400, 'Вход не выполнен', 'Ответ пришёл от другого сервиса. Начните вход в «Потоке» ещё раз.');
      done.reject(new ConnectionError('protocol'));
    } else if (code) done.resolve({ code, response });
    else {
      show(response, 400, 'Вход не выполнен', 'Вернитесь в «Поток» и попробуйте ещё раз.');
      done.reject(new ConnectionError(error === 'access_denied' ? 'declined' : 'signIn', error ?? undefined));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new ConnectionError('gateway');
  host = '127.0.0.1:' + address.port;
  return { redirect: 'http://' + host + '/oauth/callback', result, close() { server.close(); server.closeIdleConnections(); } };
}

export async function signIn(network: ServerNetwork, { url, scope, signal, open }: {
  url: string; scope?: string; signal: AbortSignal;
  open: (page: string) => void;
}): Promise<string> {
  const { found, scope: asked, metadata } = await discover(network, url, signal);
  if (!metadata) throw new ConnectionError('registration');
  const state = randomBytes(32).toString('base64url');
  const browser = await callback(state, () => ({ value: metadata.issuer,
    required: (metadata as { authorization_response_iss_parameter_supported?: boolean }).authorization_response_iss_parameter_supported }));
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = '';
  let next: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: browser.redirect,
    clientMetadata: { client_name: 'Flow', redirect_uris: [browser.redirect], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none' },
    state: () => state,
    clientInformation: () => client,
    saveClientInformation: value => { client = value; },
    tokens: () => undefined,
    saveTokens: value => { tokens = value; },
    redirectToAuthorization: value => { next = value; },
    saveCodeVerifier: value => { verifier = value; },
    codeVerifier: () => verifier,
    discoveryState: () => found,
  };
  // Without this scope many providers give a sign-in for an hour only.
  const wide = scope ?? asked ?? found.resourceMetadata?.scopes_supported?.join(' ');
  const offline = wide && metadata.scopes_supported?.includes('offline_access') && !wide.split(' ').includes('offline_access');
  const step = (authorizationCode?: string) => auth(provider, { serverUrl: url, scope: offline ? wide + ' offline_access' : wide, fetchFn: network.fetch, authorizationCode });
  try {
    await step().catch((error: unknown) => {
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError(client ? 'protocol' : 'registration');
    });
    const local = next?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(next.hostname) && new URL(url).protocol === 'http:';
    if (!next || (next.protocol !== 'https:' && !local)) throw new ConnectionError('protocol');
    signal.throwIfAborted();
    open(next.href);
    const { code, response } = await new Promise<Returned>((resolve, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason as Error); }, { once: true });
      browser.result.then(resolve, reject);
    });
    try { await step(code); } catch (error) {
      show(response, 502, 'Вход не выполнен', 'Сервис не подтвердил вход. Вернитесь в «Поток» и попробуйте ещё раз.');
      throw error instanceof ConnectionError ? error : new ConnectionError('signIn');
    }
    show(response, 200, 'Вход выполнен', 'Эту страницу можно закрыть. Вернитесь в «Поток».');
    if (!client || !tokens) throw new ConnectionError('protocol');
    return JSON.stringify({ client, tokens, found, ...until(tokens) } satisfies Session);
  } finally { browser.close(); }
}
