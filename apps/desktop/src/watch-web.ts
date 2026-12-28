import { lookup, type LookupAddress } from 'node:dns';
import { request as plainRequest, type IncomingMessage } from 'node:http';
import { request as secureRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import * as tls from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';
import { oneLine, refusal, type ObserveResponse, type ObserveTransport, ReadRefused } from '@flow/integrations';
import { loopbackHost, readingText, type Reading } from '@flow/shared';
import { decodeBody, htmlText } from './html-text';

// S8-10: the web as an observation reads it, without anybody's sign-in. Every address is checked where it is connected to,
// after DNS and after each redirect: the reader stands inside the person's network, and a page or an agent must not learn
// through it what is there. What the person typed themselves may be on this computer or in their company's network.
const never = new BlockList(), inner = new BlockList();
never.addSubnet('0.0.0.0', 8);
never.addSubnet('169.254.0.0', 16);
never.addSubnet('224.0.0.0', 3);
never.addAddress('::', 'ipv6');
never.addSubnet('fe80::', 10, 'ipv6');
never.addSubnet('ff00::', 8, 'ipv6');
inner.addSubnet('10.0.0.0', 8);
inner.addSubnet('100.64.0.0', 10);
inner.addSubnet('127.0.0.0', 8);
inner.addSubnet('172.16.0.0', 12);
inner.addSubnet('192.0.0.0', 24);
inner.addSubnet('192.168.0.0', 16);
inner.addSubnet('198.18.0.0', 15);
inner.addAddress('::1', 'ipv6');
inner.addSubnet('fc00::', 7, 'ipv6');
// Addresses that carry an IPv4 one inside and may lead to it.
inner.addSubnet('64:ff9b::', 96, 'ipv6');
inner.addSubnet('2002::', 16, 'ipv6');
const local = new BlockList();
local.addSubnet('127.0.0.0', 8);
local.addAddress('::1', 'ipv6');
const within = (list: BlockList, address: string) => list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
export const bareHost = (host: string) => host.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
/** A bare address of the sixth version has lost the brackets the name of this computer is known by. */
const thisComputer = (host: string) => loopbackHost(isIP(host) === 6 ? '[' + host + ']' : host);
/**
 * May the connection go to this address? `own`: the person typed it. This computer is reached only by its own name, so
 * that no site can point there through DNS.
 */
export function reachable(address: string, host: string, own: boolean) {
  if (within(never, address)) return false;
  if (within(local, address)) return own && thisComputer(host);
  return own || !within(inner, address);
}
/** Whether the address itself already says that it is inside: then an agent's request is refused without a connection. */
export function innerHost(address: string) {
  const host = bareHost(new URL(address).hostname);
  return thisComputer(host) || host.endsWith('.localhost') || (isIP(host) ? !reachable(host, host, false) : !host.includes('.') || /\.(?:local|internal|intranet|lan|home|corp|test)$/.test(host));
}
const lookupFor = (host: string, own: boolean): LookupFunction => (name, options, done) => lookup(name, options, (error, addresses: string | LookupAddress[], family) => {
  if (error) return done(error, '');
  if ((typeof addresses === 'string' ? [addresses] : addresses.map(item => item.address)).some(address => !reachable(address, host, own)))
    return done(Object.assign(new Error('Closed address'), { code: 'ECLOSED' }), '');
  done(null, addresses, family);
});

const largest = 2 * 1024 * 1024, patience = 20_000;
let authorities: string[] | undefined;
export interface WebAnswer { status: number; headers: Record<string, string | undefined>; body: Buffer }
export interface WebRequest { url: string; own: boolean; signal: AbortSignal; headers?: Record<string, string>; method?: 'GET' | 'POST'; body?: string }
/** One request. Not signed in anywhere: no cookie, no credential, no referrer. */
export async function webRequest({ url, own, signal, headers, method = 'GET', body }: WebRequest): Promise<WebAnswer> {
  const target = new URL(url), host = bareHost(target.hostname), secure = target.protocol === 'https:';
  if (!secure && !(target.protocol === 'http:' && thisComputer(host)) || target.username || target.password) throw new ReadRefused('unsupported');
  if (isIP(host) ? !reachable(host, host, own) : thisComputer(host) && !own) throw new ReadRefused('access');
  authorities ??= [...tls.rootCertificates, ...tls.getCACertificates('system')];
  const stop = AbortSignal.any([signal, AbortSignal.timeout(patience)]);
  const options = { method, signal: stop, agent: false as const, lookup: lookupFor(host, own),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; Flow)', 'accept-encoding': 'gzip, deflate, br', 'accept-language': 'ru,en;q=0.8', ...headers,
      ...(body !== undefined && { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }) } };
  let response: IncomingMessage | undefined;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const sent = secure ? secureRequest(target, { ...options, ca: authorities, minVersion: 'TLSv1.2' }, resolve) : plainRequest(target, options, resolve);
      sent.once('error', reject);
      sent.end(body);
    });
    const plain = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]));
    return { status: response.statusCode ?? 0, headers: plain, body: await collect(unpacked(response), response) };
  } catch (error) {
    if (signal.aborted || error instanceof ReadRefused) throw error;
    const code = String((error as { code?: unknown }).code);
    throw new ReadRefused(code === 'ECLOSED' ? 'access' : code.startsWith('Z_') || code.startsWith('ERR__ERROR_') ? 'unsupported' : 'offline');
  } finally { response?.destroy(); }
}
function unpacked(response: IncomingMessage): Readable {
  const coding = response.headers['content-encoding']?.trim().toLowerCase();
  const through = coding === 'gzip' || coding === 'x-gzip' ? createGunzip() : coding === 'br' ? createBrotliDecompress() : coding === 'deflate' ? createInflate() : undefined;
  if (!through) return response;
  response.once('error', error => through.destroy(error));
  return response.pipe(through);
}
async function collect(stream: Readable, response: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of stream as AsyncIterable<Buffer>) {
    size += part.length;
    // What is unpacked counts: a small file may hold gigabytes.
    if (size > largest) { response.destroy(); throw new ReadRefused('unsupported'); }
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** The JSON interface of one system. Its address is fixed here; a redirect means a sign-in page and is not followed. */
export function webApi(origin: string, own: boolean, signal: AbortSignal, headers: Record<string, string> = {}, send = webRequest): ObserveTransport {
  return async ({ path, query, body }) => {
    const answer = await send({ url: apiAddress(origin, path, query), own, signal, headers: { accept: 'application/json', ...headers },
      ...(body !== undefined && { method: 'POST' as const, body: JSON.stringify(body) }) });
    return apiAnswer(answer);
  };
}
export function apiAddress(origin: string, path: string, query: Array<[string, string]> = []) {
  const url = new URL(origin.replace(/\/$/, '') + '/' + path.replace(/^\//, ''));
  for (const [name, value] of query) url.searchParams.append(name, value);
  // A name from a link never walks out of the system it was in.
  if (!url.href.startsWith(origin.replace(/\/$/, '') + '/')) throw new ReadRefused('unsupported');
  return url.href;
}
export function apiAnswer({ status, headers, body }: WebAnswer): ObserveResponse {
  if (status >= 300 && status < 400) throw new ReadRefused('signin');
  let value: unknown;
  try { value = JSON.parse(body.toString('utf8')); }
  // The sign-in page of a company's front door answers 200 to everything.
  catch { if (status >= 200 && status < 300) throw new ReadRefused(/html/i.test(headers['content-type'] ?? '') ? 'signin' : 'unsupported'); }
  return { status, headers, body: value };
}

export type WebPage = { page: Reading & { password: boolean; /** Almost no text, but scripts that may draw it. */ empty: boolean }; url: string } | 'same';
/**
 * A page with up to five redirects. `If-None-Match` belongs to the address the person named, not to where it leads, and so
 * does their word for an address inside: a site they named cannot send the reader on into their network.
 */
export async function webPage(url: string, own: boolean, signal: AbortSignal, tag?: string, send = webRequest): Promise<WebPage> {
  let address = url, mine = own;
  for (let step = 0; step <= 5; step++) {
    const answer = await send({ url: address, own: mine, signal, headers: { accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      ...(tag && step === 0 && { 'if-none-match': tag }) } });
    if (answer.status === 304 && tag && step === 0) return 'same';
    if ([301, 302, 303, 307, 308].includes(answer.status)) {
      const next = answer.headers.location;
      if (!next || !URL.canParse(next, address)) throw new ReadRefused('unsupported');
      const target = new URL(next, address);
      // Down from https to a page of this computer, or to a scheme of another program: never.
      if (target.protocol !== 'https:' && !(target.protocol === 'http:' && new URL(address).origin === target.origin)) throw new ReadRefused('unsupported');
      target.hash = '';
      mine &&= target.host === new URL(url).host;
      address = target.href;
      continue;
    }
    if (answer.status < 200 || answer.status >= 300) throw refusal(answer);
    const type = (answer.headers['content-type'] ?? '').toLowerCase();
    const etag = answer.headers.etag;
    const mark = etag && etag.length <= 200 && step === 0 ? { tag: etag } : {};
    const body = () => decodeBody(answer.body, type);
    if (/html|xhtml/.test(type) || (!type && /^\s*<(?:!doctype|html)/i.test(answer.body.toString('latin1', 0, 200)))) {
      const read = htmlText(body());
      const empty = read.scripts && read.text.replace(/\s/g, '').length < 200;
      return { url: address, page: { title: read.title || new URL(url).hostname, text: read.text.slice(0, readingText), facts: {}, password: read.password, empty, ...(!empty && mark) } };
    }
    if (!/^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml)\b)/.test(type)) throw new ReadRefused('unsupported');
    const text = body().replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, ' ').trim();
    const { pathname, hostname } = new URL(url);
    let name = pathname.split('/').at(-1) ?? '';
    try { name = decodeURIComponent(name); } catch { /* Shown as the address has it. */ }
    return { url: address, page: { title: oneLine(name, 300) || hostname, text: text.slice(0, readingText), facts: {}, password: false, empty: false, ...mark } };
  }
  throw new ReadRefused('unsupported');
}
