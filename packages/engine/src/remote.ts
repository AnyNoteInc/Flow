import { z } from 'zod';
import { decode, publicApiPath, type Method } from './api.js';

// TODO(open-question-8): the n8n address on the real server, and HTTPS there: on the stand
// the API key crosses only the internal network, by service name, never a published port.
export const remoteN8nOrigin = z.string().max(256).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash && value === url.origin;
}, 'Expected an n8n origin');

export interface RemoteN8nOptions {
  origin: string;
  apiKey: string;
  transport?: typeof fetch;
  timeoutMs?: number;
}

/** The team server's client for n8n in queue mode: the public API with an API key, nothing else. */
export function remoteN8n(options: RemoteN8nOptions) {
  const origin = remoteN8nOrigin.parse(options.origin);
  if (!/^[\x21-\x7e]{16,1024}$/.test(options.apiKey)) throw new Error('Invalid n8n API key');
  const transport = options.transport ?? fetch;
  return {
    async request(method: Method, path: string, data?: unknown) {
      if (!publicApiPath.test(path)) throw new Error('Invalid n8n operation');
      const response = await transport(origin + '/api/v1/' + path, {
        method, redirect: 'error', credentials: 'omit',
        headers: { 'x-n8n-api-key': options.apiKey, ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
      return decode(response);
    },
  };
}
export type RemoteN8n = ReturnType<typeof remoteN8n>;
