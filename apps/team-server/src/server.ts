import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TeamDevice, TeamStore } from '@flow/db';
import { teamEnrollRequest, teamProtocolVersion, teamServerConfig, type TeamServerConfig } from '@flow/shared';
import { PublicationError, type Publications } from './publications.js';

export interface TeamLogger {
  log(level: 'info' | 'warn' | 'error', event: string, msg: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
interface Options {
  config: TeamServerConfig;
  store: TeamStore;
  publications: Publications;
  logger: TeamLogger;
  version: string;
  now?: () => number;
}

class HttpError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
// A team workflow is at most 24 nodes; the approved copy with its metadata fits well within this.
const bodyLimit = 256 * 1024;
const enrollPerMinute = 10;
const connectionsPerAddress = 32;
const requestTimeout = 15_000;

async function privateKey(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error('Unsafe TLS key file');
    return await handle.readFile();
  } finally { await handle.close(); }
}
async function readBody(req: IncomingMessage) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > bodyLimit) throw new HttpError(413);
  const parts: Buffer[] = [];
  let length = 0;
  for await (const piece of req as AsyncIterable<Buffer>) {
    length += piece.length;
    if (length > bodyLimit) throw new HttpError(413);
    parts.push(piece);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown; } catch { throw new HttpError(400); }
}
function send(res: ServerResponse, status: number, body?: unknown) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }) });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

/** The team core's API for desktops: enrollment, the device's identity, and approved publications. */
export async function startTeamServer(options: Options) {
  const config = teamServerConfig.parse(options.config);
  const { store, logger, publications } = options;
  const now = options.now ?? Date.now;
  const tls = config.tls && { cert: await readFile(config.tls.cert), key: await privateKey(config.tls.key) };

  const windows = new Map<string, { start: number; count: number }>();
  function count(key: string) {
    const time = now();
    // Forget old windows so many source addresses cannot grow the map without bound.
    if (windows.size > 10_000) for (const [name, item] of windows) if (time - item.start >= 60_000) windows.delete(name);
    const window = windows.get(key);
    if (!window || time - window.start >= 60_000) { windows.set(key, { start: time, count: 1 }); return 1; }
    return ++window.count;
  }
  function authenticate(req: IncomingMessage): TeamDevice {
    const match = /^Bearer (flt_[A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization ?? ''));
    const device = match && store.device(match[1]!);
    if (!device) throw new HttpError(401);
    return device;
  }
  function json(req: IncomingMessage) {
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415);
    return readBody(req);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://team.invalid');
    const route = req.method + ' ' + url.pathname;
    if (route === 'GET /v1/health') return send(res, 200, { status: 'ok' });
    if (route === 'POST /v1/enroll') {
      const address = req.socket.remoteAddress ?? 'unknown';
      if (count('enroll:' + address) > enrollPerMinute) throw new HttpError(429);
      const request = teamEnrollRequest.safeParse(await json(req));
      if (!request.success) throw new HttpError(400);
      const enrolled = store.enroll(request.data.code, request.data.device);
      if (!enrolled) {
        // A short hash of the address shows guessing without writing the address itself to the log.
        const from = createHash('sha256').update(address).digest('hex').slice(0, 12);
        logger.log('warn', 'team.enroll.rejected', 'Код приглашения не принят', { source: 'team-server', data: { from } });
        throw new HttpError(401);
      }
      logger.log('info', 'team.enrolled', 'Устройство подключено', { source: 'team-server', data: { device: enrolled.device.id } });
      return send(res, 200, { protocol: teamProtocolVersion, server: store.server, deviceId: enrolled.device.id,
        user: enrolled.device.user, token: enrolled.token });
    }
    const device = authenticate(req);
    if (route === 'GET /v1/me')
      return send(res, 200, { protocol: teamProtocolVersion, server: store.server, version: options.version, user: device.user, deviceId: device.id });
    if (route === 'POST /v1/publications') {
      const body = await json(req);
      try {
        const result = await publications.publish(device, body);
        logger.log('info', 'team.published', 'Процесс развёрнут на сервере', { source: 'team-server',
          data: { workflow: result.workflowId, revision: result.version.revision, status: result.status, device: device.id } });
        return send(res, 200, result);
      } catch (error) {
        if (!(error instanceof PublicationError)) throw error;
        logger.log('warn', 'team.publish.rejected', 'Публикация не применена', { source: 'team-server',
          data: { reason: error.message, ...(error.detail ? { cause: error.detail } : {}), device: device.id } });
        throw new HttpError(error.status);
      }
    }
    const status = /^GET \/v1\/publications\/([a-z][a-z0-9-]{0,39})$/.exec(route);
    if (status) {
      const found = publications.status(device, status[1]!);
      return found ? send(res, 200, found) : send(res, 404);
    }
    throw new HttpError(404);
  }

  const connections = new Map<string, number>();
  const serverOptions = { requestTimeout, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 8192 };
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) logger.log('error', 'team.request.failed', 'Запрос к серверу команды не выполнен', { source: 'team-server' });
      if (status === 413) res.setHeader('connection', 'close');
      send(res, status);
    });
  };
  const server = tls ? createHttpsServer({ ...serverOptions, ...tls }, listener) : createHttpServer(serverOptions, listener);
  server.maxConnections = 512;
  server.on('connection', socket => {
    const address = socket.remoteAddress ?? 'unknown';
    const open = (connections.get(address) ?? 0) + 1;
    if (open > connectionsPerAddress) { socket.destroy(); return; }
    connections.set(address, open);
    socket.once('close', () => {
      const left = (connections.get(address) ?? 1) - 1;
      if (left) connections.set(address, left); else connections.delete(address);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, () => { server.off('error', reject); resolve(); });
  });
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeIdleConnections();
      await publications.idle();
      await closed;
    },
  };
}
export type TeamServer = Awaited<ReturnType<typeof startTeamServer>>;
