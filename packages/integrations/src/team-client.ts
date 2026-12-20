import { request as httpsRequest, type RequestOptions } from 'node:https';
import tls from 'node:tls';
import { teamWorkerRequest, teamWorkerResponse, type TeamWorkerRequest, type TeamWorkerResponse } from '@flow/shared';

type Send = (url: URL, options: RequestOptions, body: string | undefined) => Promise<{ status: number; text: string }>;
// A page holds at most 50 cards of a few kilobytes each; a relay page, as for the relay itself, 100 events.
const maxBody = 8 * 1024 * 1024;
const untrusted = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED',
  'CERT_SIGNATURE_FAILURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH']);
class Untrusted extends Error {}
class Invalid extends Error {}

let roots: string[] | undefined;
/** The certificate authorities of the operating system and Node; the stand adds its own. */
export function systemAuthorities() {
  if (!roots) {
    const read = (tls as { getCACertificates?: (kind: 'system' | 'bundled') => string[] }).getCACertificates;
    roots = read ? [...new Set([...read('system'), ...read('bundled')])] : [...tls.rootCertificates];
  }
  return roots;
}

const send: Send = (url, options, body) => new Promise((resolve, reject) => {
  const req = httpsRequest(url, options, res => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBody) { req.destroy(new Invalid('Response too large')); return; }
      chunks.push(chunk);
    });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', reject);
  });
  req.on('error', error => {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    reject(untrusted.has(code) ? new Untrusted(code) : error);
  });
  req.on('timeout', () => req.destroy(new Error('Team server timeout')));
  req.end(body);
});

function route(input: TeamWorkerRequest): { method: 'GET' | 'POST'; path: string; body?: unknown } {
  switch (input.type) {
    case 'team.enroll': return { method: 'POST', path: 'v1/enroll', body: input.enroll };
    case 'team.me': return { method: 'GET', path: 'v1/me' };
    case 'team.publish': return { method: 'POST', path: 'v1/publications', body: input.publication };
    case 'team.publication': return { method: 'GET', path: 'v1/publications/' + input.workflowId };
    case 'team.inbox': return { method: 'GET', path: 'v1/inbox?after=' + input.after + '&wait=' + input.waitSeconds };
    case 'team.decide': return { method: 'POST', path: 'v1/inbox/decisions', body: input.decision };
    case 'team.runs': return { method: 'GET', path: 'v1/runs' };
    case 'team.relay.pull': return { method: 'POST', path: 'v1/relay/pull', body: input.pull };
    case 'team.relay.ack': return { method: 'POST', path: 'v1/relay/ack', body: input.ack };
  }
}

/**
 * Executes one request to the team core in the connectors process. The answer carries the
 * HTTP status and the JSON body for the desktop core to validate; errors carry only a reason,
 * never the token, the address or the body.
 */
export async function teamRequest(raw: TeamWorkerRequest, transport: Send = send): Promise<TeamWorkerResponse> {
  const input = teamWorkerRequest.parse(raw);
  const { id } = input;
  const call = route(input);
  const url = new URL(call.path, input.server);
  const body = call.body === undefined ? undefined : JSON.stringify(call.body);
  const wait = input.type === 'team.inbox' ? input.waitSeconds : input.type === 'team.relay.pull' ? input.pull.waitSeconds : 0;
  // The stand's own authority is trusted only for a loopback server, never for a named host.
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  const options: RequestOptions = {
    // The socket timeout covers silence; the signal bounds the whole exchange, slow bodies included.
    method: call.method, timeout: (wait + 15) * 1000, signal: AbortSignal.timeout((wait + 15) * 1000), agent: false,
    ca: input.ca && loopback ? [...systemAuthorities(), input.ca] : systemAuthorities(),
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
      ...('token' in input ? { authorization: 'Bearer ' + input.token } : {}),
    },
  };
  let answer: { status: number; text: string };
  try { answer = await transport(url, options, body); } catch (error) {
    return teamWorkerResponse.parse({ type: 'team.error', id,
      reason: error instanceof Untrusted ? 'untrusted' : error instanceof Invalid ? 'invalid' : 'unreachable' });
  }
  if (answer.status < 200 || answer.status > 599) return teamWorkerResponse.parse({ type: 'team.error', id, reason: 'invalid' });
  let parsed: unknown = null;
  if (answer.text) {
    try { parsed = JSON.parse(answer.text); } catch { return teamWorkerResponse.parse({ type: 'team.error', id, reason: 'invalid' }); }
  }
  return teamWorkerResponse.parse({ type: 'team.reply', id, status: answer.status, body: parsed });
}
