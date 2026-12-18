import { Agent, request } from 'node:http';

interface LocalRequest {
  method: string;
  redirect: 'error';
  headers: Record<string, string>;
  signal: AbortSignal;
  body?: string;
  maxBytes?: number;
}
export class EngineTimeout extends Error {
  constructor() { super('Local engine timed out'); }
}

// Use a private Agent with no inherited proxy. The global fetch dispatcher and
// http.globalAgent can both route even 127.0.0.1 through an environment proxy.
export async function loopback(url: string, options: LocalRequest): Promise<Response> {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password ||
      endpoint.hash || options.redirect !== 'error') throw new Error('Unsafe engine endpoint');
  const agent = new Agent({ keepAlive: false });
  const { method, headers, signal, body } = options;
  try {
    signal.throwIfAborted();
    return await new Promise<Response>((resolve, reject) => {
      const outgoing = request(endpoint, { agent, method, headers, signal }, incoming => {
        const chunks: Buffer[] = [];
        let length = 0;
        incoming.on('error', reject);
        incoming.on('data', (data: Buffer) => {
          length += data.length;
          if (length > (options.maxBytes ?? 4_194_304)) incoming.destroy(new Error('Oversized local response'));
          else chunks.push(data);
        });
        incoming.once('end', () => {
          const status = incoming.statusCode;
          if (!status || (status >= 300 && status < 400)) {
            reject(new Error('Unexpected local redirect'));
            return;
          }
          try {
            const received = new Headers();
            for (let i = 0; i < incoming.rawHeaders.length; i += 2)
              received.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
            resolve(new Response(length && status !== 204 ? Buffer.concat(chunks) : null, { status, headers: received }));
          } catch { reject(new Error('Invalid local response')); }
        });
      });
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  } catch (error) {
    if (signal.reason?.name === 'TimeoutError') throw new EngineTimeout();
    throw error;
  } finally { agent.destroy(); }
}
