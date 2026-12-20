import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { maxProcessSlots, nodeRequest } from '@flow/shared';
import { StepError, type TeamRuns } from './runs.js';
import type { TeamLogger } from './server.js';

/**
 * The team core's node bridge: what 127.0.0.1 and the launcher's token are for the Solo
 * sidecar, this listener is for the n8n workers. It is reached only over the server's
 * internal network and answers a single route with the shared node token.
 * TODO(open-question-8): HTTPS and a per-worker identity on the real server.
 */
export async function startNodeBridge(options: { port: number; host: string; token: string; runs: TeamRuns; logger: TeamLogger }) {
  const expected = Buffer.from(options.token);
  const { runs, logger } = options;
  function send(res: ServerResponse, status: number, body?: unknown) {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }) });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const candidate = Buffer.from(String(req.headers['x-flow-node'] ?? ''));
    if (req.method !== 'POST' || req.url !== '/v1/step' || req.headers['content-type'] !== 'application/json' ||
        candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      logger.log('warn', 'team.bridge.refused', 'Запрос к мосту узлов отклонён', { source: 'team-server' });
      return send(res, 403);
    }
    const parts: Buffer[] = [];
    let length = 0;
    for await (const piece of req as AsyncIterable<Buffer>) {
      length += piece.length;
      if (length > 2048) return send(res, 413);
      parts.push(piece);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return send(res, 400); }
    const request = nodeRequest.safeParse(body);
    if (!request.success) return send(res, 400);
    // A worker that gives up (its 120 s deadline, or a cancelled execution) frees the slot at once.
    const left = new AbortController();
    res.once('close', () => { if (!res.writableFinished) left.abort(); });
    try {
      send(res, 200, await runs.step(request.data, left.signal));
    } catch (error) {
      if (error instanceof StepError) {
        logger.log('warn', 'team.run.step.refused', 'Шаг прогона не выполнен', { source: 'team-server', data: { reason: error.message } });
        return send(res, error.status);
      }
      throw error;
    }
  }
  // A thread may run for up to 100 s, so the request itself has no deadline; headers must arrive
  // quickly and idle sockets are checked often, so slow clients cannot hold the 64 connections.
  const server = createServer({ requestTimeout: 0, headersTimeout: 5_000, keepAliveTimeout: 5_000, maxHeaderSize: 4096,
    connectionsCheckingInterval: 1_000 }, (req, res) => {
    handle(req, res).catch(() => {
      // A worker that died or gave up mid-step is not a core error: the step is already released.
      if (res.destroyed || req.destroyed) {
        logger.log('warn', 'team.bridge.left', 'Воркер ушёл до конца шага', { source: 'team-server' });
        return;
      }
      logger.log('error', 'team.bridge.failed', 'Шаг прогона завершился ошибкой', { source: 'team-server' });
      send(res, 500);
    });
  });
  server.maxConnections = maxProcessSlots;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
  });
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
