import { request as httpsRequest } from 'node:https';
import * as tls from 'node:tls';
import { companyCa, serviceOrigin } from '@flow/shared';
import { ApiFailure, type ApiRequest, type ApiResponse, type ApiTransport } from './company-api.js';

// HTTPS to a company system (S6-08). The connection's origin bounds every request: a path that
// leaves it is refused before a socket opens, and redirects are not followed, so the token never
// reaches another host. The company's certificate authority joins the roots that Node and the OS
// trust. The Authorization value is asked for on each request, so the token is read from the
// keychain when needed and never kept in this object, a log or an error.
export interface CompanyHttpOptions {
  origin: string;
  ca?: string;
  /**
   * The Authorization header, e.g. `Bearer …`, `Basic …` or Elasticsearch's `ApiKey …`; resolved from a
   * ${secret:…} reference by the caller. Absent for a system that takes no token (Jaeger behind the network).
   */
  authorization?: () => Promise<string>;
  timeoutMs?: number;
  maxBytes?: number;
}

const unreachable = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE']);
function failure(error: unknown) {
  if (error instanceof ApiFailure) return error;
  const code = String((error as { code?: unknown } | undefined)?.code ?? '');
  if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_SSL|ERR_TLS/.test(code)) return new ApiFailure('certificate');
  if (unreachable.has(code)) return new ApiFailure('unreachable');
  return new ApiFailure('unavailable');
}
/** A relative path below the origin: no scheme, no host, no dot segments, no encoded slashes that could climb. */
export function safePath(path: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._~%/-]{0,1023}$/.test(path) && !path.includes('//') &&
    !path.split('/').some(part => part === '.' || part === '..') && !/%2e/i.test(path);
}
function roots(ca?: string) {
  const system = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [];
  return [...tls.rootCertificates, ...system, ...(ca ? [companyCa.parse(ca)] : [])];
}

export function companyHttp(options: CompanyHttpOptions): ApiTransport {
  const origin = new URL(serviceOrigin.parse(options.origin));
  const ca = roots(options.ca);
  const timeout = options.timeoutMs ?? 20_000;
  const limit = options.maxBytes ?? 4 * 1024 * 1024;
  return async (request: ApiRequest): Promise<ApiResponse> => {
    if (!safePath(request.path)) throw new ApiFailure('address');
    const url = new URL(request.path, origin);
    if (url.origin !== origin.origin || !url.pathname.startsWith(origin.pathname)) throw new ApiFailure('address');
    for (const [key, value] of request.query) url.searchParams.append(key, value);
    const authorization = options.authorization ? await options.authorization() : undefined;
    if (authorization !== undefined && !/^(?:Bearer|Basic|ApiKey) [A-Za-z0-9._~+/=-]{1,4096}$/.test(authorization)) throw new ApiFailure('credentials');
    const body = request.body === undefined ? undefined : Buffer.from(JSON.stringify(request.body));
    return new Promise((resolve, reject) => {
      // The connectors process refuses a socket to any other host before DNS: that is "unreachable".
      let outgoing: ReturnType<typeof httpsRequest>;
      try { outgoing = httpsRequest(url, {
        method: request.method ?? 'GET', ca, timeout, agent: false, minVersion: 'TLSv1.2',
        headers: {
          accept: 'application/json', 'user-agent': 'Flow', ...(authorization && { authorization }),
          ...(body && { 'content-type': 'application/json', 'content-length': String(body.length) }),
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          incoming.resume();
          return reject(new ApiFailure('address', status));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) incoming.destroy(new ApiFailure('incompatible', status));
          else chunks.push(chunk);
        });
        incoming.on('error', error => reject(failure(error)));
        incoming.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          if (/json/i.test(incoming.headers['content-type'] ?? '') && text) {
            try { parsed = JSON.parse(text); } catch { return reject(new ApiFailure('incompatible', status)); }
          }
          const headers: Record<string, string | undefined> = {};
          for (const [key, value] of Object.entries(incoming.headers))
            headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
          resolve({ status, headers, body: parsed });
        });
      });
      } catch (error) { return reject(failure(error)); }
      outgoing.on('timeout', () => outgoing.destroy(new ApiFailure('unreachable')));
      outgoing.on('error', error => reject(failure(error)));
      outgoing.end(body);
    });
  };
}
