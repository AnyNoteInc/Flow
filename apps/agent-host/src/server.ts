import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { HostError, type AgentHost, type HostLogger } from './host.js';

// Prompt and input are at most 2000 characters each; the lease and identifiers fit easily.
const bodyLimit = 32 * 1024;
const leasePath = /^\/v1\/leases\/([0-9a-f-]{36})$/;

class HttpError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
function send(res: ServerResponse, status: number, body?: unknown) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }) });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}
async function readJson(req: IncomingMessage) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415);
  const parts: Buffer[] = [];
  let length = 0;
  for await (const piece of req as AsyncIterable<Buffer>) {
    length += piece.length;
    if (length > bodyLimit) throw new HttpError(413);
    parts.push(piece);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown; } catch { throw new HttpError(400); }
}

/**
 * The agent host's API for the team core only. Every call but the health check carries the
 * shared token. A thread runs for as long as the core keeps the request open: a closed
 * connection interrupts it, so a lost core never leaves a thread holding a slot.
 * TODO(open-question-8): TLS or mutual TLS between the team core and agent machines.
 */
export async function startAgentServer(options: { host: AgentHost; token: string; logger: HostLogger; listen: { host: string; port: number } }) {
  const expected = Buffer.from('Bearer ' + options.token);
  const { host, logger } = options;
  function authorized(req: IncomingMessage) {
    const candidate = Buffer.from(String(req.headers.authorization ?? ''));
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const route = req.method + ' ' + (req.url ?? '/');
    if (route === 'GET /v1/health') return send(res, 200, { status: 'ok' });
    if (!authorized(req)) {
      logger.log('warn', 'agent.request.unauthorized', 'Запрос без токена ядра отклонён', { source: 'agent-host' });
      throw new HttpError(401);
    }
    if (route === 'GET /v1/hello') return send(res, 200, host.hello());
    if (route === 'GET /v1/status') return send(res, 200, host.status());
    if (route === 'POST /v1/leases') return send(res, 201, host.acquire(await readJson(req)));
    const lease = req.method === 'DELETE' ? leasePath.exec(req.url ?? '') : null;
    if (lease) return send(res, host.release(lease[1]!) ? 204 : 404);
    if (route === 'POST /v1/tasks') {
      const body = await readJson(req);
      const closed = new AbortController();
      res.once('close', () => { if (!res.writableFinished) closed.abort(); });
      return send(res, 200, await host.perform(body, closed.signal));
    }
    throw new HttpError(404);
  }

  const server = createServer({ requestTimeout: 0, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 8192 }, (req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError || error instanceof HostError ? error.status : error instanceof z.ZodError ? 400 : 500;
      if (status === 500) logger.log('error', 'agent.request.failed', 'Запрос к сервису агентов не выполнен', { source: 'agent-host' });
      if (status === 413) res.setHeader('connection', 'close');
      send(res, status);
    });
  });
  // The team core is the only client; it keeps one connection per slot plus a few for leases.
  server.maxConnections = 128;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.listen.port, options.listen.host, () => { server.off('error', reject); resolve(); });
  });
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      host.close();
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
export type AgentServer = Awaited<ReturnType<typeof startAgentServer>>;
