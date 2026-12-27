import { lookup } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { pipeline, Readable, Transform } from 'node:stream';
import * as tls from 'node:tls';
import type { ServerReason } from '@flow/shared';

export class ConnectionError extends Error {
  /** `sent`: the request may have reached the server. */
  constructor(readonly reason: ServerReason, readonly detail?: string, readonly sent = false) { super(reason); }
}

const list = (...ranges: [string, number][]) => {
  const found = new BlockList();
  for (const [address, prefix] of ranges) found.addSubnet(address, prefix, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  return found;
};
// Metadata services of cloud machines answer there, and no server of a person does.
const never = list(['0.0.0.0', 8], ['169.254.0.0', 16], ['100.100.100.200', 32], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['::', 128], ['fe80::', 10], ['fd00:ec2::', 32], ['ff00::', 8], ['64:ff9b::a9fe:0', 112]);
const computer = list(['127.0.0.0', 8], ['::1', 128]);
const company = list(['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['fc00::', 7]);
const zones = ['internet', 'company', 'computer', 'never'] as const;
type Zone = typeof zones[number];
/** BlockList also finds an IPv4 address written as IPv6 (`::ffff:127.0.0.1`). */
export function zoneOf(address: string): Zone {
  const kind = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  return never.check(address, kind) ? 'never' : computer.check(address, kind) ? 'computer' : company.check(address, kind) ? 'company' : 'internet';
}
const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$|\.+$/g, '');
const named = (host: string) => host === 'localhost' || (isIP(host) > 0 && zoneOf(host) === 'computer');

const maxAnswer = 16 * 1024 * 1024;
const maxLine = 8 * 1024 * 1024;
/** An event stream may stay open for hours: only one of its lines is limited. */
function limited(stream: boolean) {
  let size = 0;
  return new Transform({ transform(chunk: Buffer, _, done) {
    const line = stream ? chunk.lastIndexOf(10) : -1;
    size = line < 0 ? size + chunk.length : chunk.length - line - 1;
    if (size > (stream ? maxLine : maxAnswer)) done(new ConnectionError('tooLarge', undefined, true));
    else done(null, chunk);
  } });
}

const reasons: [RegExp, ServerReason][] = [
  [/^(?:ENOTFOUND|EAI_\w+)$/, 'address'], [/^(?:ETIMEDOUT|ESOCKETTIMEDOUT)$/, 'timeout'],
  [/CERT|SELF_SIGNED|UNABLE_TO|^ERR_TLS|^EPROTO$|SSL/, 'certificate'],
];
function failure(error: unknown, sent: boolean): ConnectionError {
  if (error instanceof ConnectionError) return error;
  const code = String((error as { code?: unknown } | undefined)?.code ?? '');
  const reason = reasons.find(([form]) => form.test(code))?.[1] ?? 'refused';
  return new ConnectionError(reason, undefined, sent && reason === 'refused' && code !== 'ECONNREFUSED');
}

let authorities: string[] | undefined;
/** Servers of a company are signed by its own authority, which the system knows and Node.js does not. */
function trusted() {
  if (authorities) return authorities;
  let own: string[] = [];
  try { own = tls.getCACertificates('system'); } catch { /* This system does not tell. */ }
  return authorities = [...tls.rootCertificates, ...own];
}

/**
 * The network of one server (S8-06). An address the person confirmed may be in the company or on this computer. Any other
 * address, such as a sign-in page the server names, may not reach further inside than the server itself does.
 */
export function serverNetwork(address: string, { loopback = false, broken }: {
  loopback?: boolean;
  /** A stream of events stopped in the middle: the client of the protocol would wait for its answer. */
  broken?: (error: ConnectionError) => void;
} = {}) {
  const home = new URL(address);
  let reach: Zone = named(hostOf(home)) ? 'computer' : 'internet';
  /** The last failure of the network itself, which the client of the protocol may hide behind an error of its own. */
  let last: ConnectionError | undefined;
  function admit(url: URL, addresses: string[]) {
    const own = url.origin === home.origin;
    const found = addresses.map(zoneOf).reduce((a, b) => zones.indexOf(a) > zones.indexOf(b) ? a : b, 'internet');
    if (!addresses.length || found === 'never' || (loopback && found !== 'computer') ||
        // A public name that leads to this computer is a trick, not a server.
        (found === 'computer' && !(named(hostOf(url)) && reach === 'computer'))) throw new ConnectionError('blocked');
    if (own && found === 'company') reach = 'company';
    else if (!own && zones.indexOf(found) > zones.indexOf(reach)) throw new ConnectionError('blocked');
  }
  const guarded = (url: URL): LookupFunction => (name, options, done) => lookup(name, options, (error, addresses, family) => {
    try {
      if (error) throw error;
      admit(url, typeof addresses === 'string' ? [addresses] : addresses.map(item => item.address));
    } catch (refusal) { done(refusal as NodeJS.ErrnoException, ''); return; }
    done(null, addresses, family);
  });
  const agents = { 'http:': new HttpAgent({ keepAlive: true }), 'https:': new HttpsAgent({ keepAlive: true }) };

  async function send(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const secure = url.protocol === 'https:';
    if ((!secure && !(url.protocol === 'http:' && named(hostOf(url)))) || url.username || url.password) throw new ConnectionError('blocked');
    if (isIP(hostOf(url))) admit(url, [hostOf(url)]);
    const headers = new Headers(init.headers);
    headers.set('user-agent', 'Flow');
    // Nothing here unpacks an answer.
    headers.set('accept-encoding', 'identity');
    // The protocol client sends text and forms only.
    const body = init.body === undefined || init.body === null ? undefined : Buffer.from(String(init.body as string | URLSearchParams));
    if (body) headers.set('content-length', String(body.length));
    const method = init.method ?? 'GET';
    let sent = false;
    // A sign-in page answers soon; a tool may work for minutes, and its own time limit closes the connection.
    const signals = [init.signal, url.origin === home.origin && method === 'POST' ? undefined : AbortSignal.timeout(20_000)].filter(item => !!item);
    const waiting = AbortSignal.any(signals);
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = (secure ? httpsRequest : httpRequest)(url, {
        method, headers: Object.fromEntries(headers), agent: agents[secure ? 'https:' : 'http:'], lookup: guarded(url),
        ...(secure && { ca: trusted(), minVersion: 'TLSv1.2' as const, rejectUnauthorized: true }),
      });
      const stop = () => { request.destroy(waiting.reason instanceof DOMException && waiting.reason.name === 'TimeoutError' ? new ConnectionError('timeout', undefined, sent) : waiting.reason as Error); };
      if (waiting.aborted) stop();
      waiting.addEventListener('abort', stop, { once: true });
      const connecting = setTimeout(() => { request.destroy(new ConnectionError('timeout')); }, 15_000);
      const connected = () => { clearTimeout(connecting); sent = true; };
      request.once('socket', socket => { if (socket.connecting) socket.once(secure ? 'secureConnect' : 'connect', connected); else connected(); });
      request.on('error', error => { clearTimeout(connecting); waiting.removeEventListener('abort', stop); reject(init.signal?.aborted ? error : failure(error, sent)); });
      request.once('response', response => {
        // From here on only the caller ends the answer: a stream of events has no time limit.
        waiting.removeEventListener('abort', stop);
        const end = () => { response.destroy(init.signal!.reason as Error); };
        init.signal?.addEventListener('abort', end, { once: true });
        response.once('close', () => init.signal?.removeEventListener('abort', end));
        response.on('error', () => { /* The reader of the content sees it. */ });
        resolve(response);
      });
      request.end(body);
    });
    const status = answer.statusCode ?? 502;
    const known = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) for (const item of [value ?? []].flat()) known.append(name, item);
    const empty = [101, 204, 205, 304].includes(status) || status < 200 || status > 599;
    if (empty) answer.resume();
    const stream = /^text\/event-stream\b/i.test(answer.headers['content-type'] ?? '');
    const content = empty ? null : pipeline(answer, limited(stream), error => {
      // A reader that has seen enough also ends the stream; that is no failure.
      if (error && stream && method === 'POST' && (error instanceof ConnectionError || error.code === 'ECONNRESET')) broken?.(failure(error, true));
    });
    return new Response(content && Readable.toWeb(content) as ReadableStream<Uint8Array>, { status: empty && status !== 204 ? 502 : status, headers: known });
  }
  return {
    async fetch(input: string | URL, init?: RequestInit) {
      try {
        const answer = await send(input, init);
        last = undefined;
        return answer;
      } catch (error) {
        if (error instanceof ConnectionError) last = error;
        throw error;
      }
    },
    failure: () => last,
    close() { for (const agent of Object.values(agents)) agent.destroy(); },
  };
}
export type ServerNetwork = ReturnType<typeof serverNetwork>;
