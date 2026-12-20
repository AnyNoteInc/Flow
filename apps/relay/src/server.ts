import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { RelayQueue } from '@flow/db';
import { relayAck, relayConfig, relayPullRequest, sourceKind, teamProtocolVersion, type RelayConfig, type SourceKind } from '@flow/shared';
import { parse, verify } from './adapters.js';
import type { SecretProvider } from '@flow/config';

export interface RelayLogger {
  log(level: 'info' | 'warn' | 'error', event: string, msg: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
interface Options {
  config: RelayConfig;
  queue: RelayQueue;
  secrets: SecretProvider;
  logger: RelayLogger;
  /** Called with every resolved secret so logs can redact it. */
  protect?: (value: string) => void;
  now?: () => number;
}

class HttpError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
const apiLimit = 4096;
const minimumSecret = 32;
const pullsPerConsumer = 2;
const connectionsPerAddress = 32;
const hookTimeout = 10_000;

/** The TLS key is a secret too: a private regular file, opened without following links. */
async function privateKey(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error('Unsafe TLS key file');
    return await handle.readFile();
  } finally { await handle.close(); }
}

function digest(value: string) { return createHash('sha256').update(value).digest(); }

async function readBody(req: IncomingMessage, limit: number) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413);
  const parts: Buffer[] = [];
  let length = 0;
  try {
    for await (const piece of req as AsyncIterable<Buffer>) {
      length += piece.length;
      if (length > limit) throw new HttpError(413);
      parts.push(piece);
    }
  } catch (error) {
    // A client that hangs up mid-body is not a relay failure (S5-14): nothing to log or answer.
    if (error instanceof HttpError) throw error;
    throw new HttpError(400);
  }
  return Buffer.concat(parts);
}
function json(body: Buffer) {
  try { return JSON.parse(body.toString('utf8')) as unknown; } catch { throw new HttpError(400); }
}
function send(res: ServerResponse, status: number, body?: unknown) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

/** Starts the relay. Missing or unsafe secrets stop the start: the relay never runs half-configured. */
export async function startRelay(options: Options) {
  const config = relayConfig.parse(options.config);
  const { queue, logger } = options;
  const now = options.now ?? Date.now;
  const sources = new Map<SourceKind, { config: RelayConfig['sources'][number]; secret: string }>();
  for (const source of config.sources) {
    const secret = await options.secrets.resolve(source.secret);
    if (secret.length < minimumSecret) throw new Error('Source secret is too short');
    options.protect?.(secret);
    sources.set(source.source, { config: source, secret });
  }
  const tokens: { consumer: string; digest: Buffer; broker: boolean }[] = [];
  for (const { consumer, token, broker } of config.consumers) {
    const value = await options.secrets.resolve(token);
    if (value.length < minimumSecret) throw new Error('Consumer token is too short');
    options.protect?.(value);
    tokens.push({ consumer, digest: digest(value), broker: broker === true });
  }
  const tls = config.tls && { cert: await readFile(config.tls.cert), key: await privateKey(config.tls.key) };

  // Fixed one-minute windows. Signed requests have their own quota, so unsigned noise
  // cannot use it up; rejected requests are logged once per window, not once per request.
  const windows = new Map<string, { start: number; count: number }>();
  function count(key: string) {
    const time = now();
    const window = windows.get(key);
    if (!window || time - window.start >= 60_000) { windows.set(key, { start: time, count: 1 }); return 1; }
    return ++window.count;
  }
  const pulls = new Map<string, number>();
  function authenticate(req: IncomingMessage) {
    const match = /^Bearer ([\x21-\x7e]{32,512})$/.exec(String(req.headers.authorization ?? ''));
    if (!match) throw new HttpError(401);
    const given = digest(match[1]!);
    // Compare with every token so the time does not depend on which consumer matched.
    let found: (typeof tokens)[number] | undefined;
    for (const item of tokens) if (timingSafeEqual(item.digest, given)) found = item;
    if (!found) throw new HttpError(401);
    return found;
  }
  /**
   * The consumer a request may act as: its own, or for the brokering team core any device it
   * names (S5-15). The core has checked the device; the relay keeps one cursor per device.
   */
  function actingAs(token: (typeof tokens)[number], requested: string) {
    if (requested === token.consumer) return requested;
    if (!token.broker || !requested.startsWith('device-')) throw new HttpError(403);
    try { queue.subscribe(requested); } catch { throw new HttpError(429); }
    return requested;
  }

  const waiters = new Set<() => void>();
  function wake() { for (const resolve of [...waiters]) resolve(); }
  let closing = false;

  async function hook(req: IncomingMessage, res: ServerResponse, name: string) {
    const parsed = sourceKind.safeParse(name);
    const source = parsed.success ? sources.get(parsed.data) : undefined;
    if (!parsed.success || !source) throw new HttpError(404);
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415);
    // A slow sender must not hold a connection for the long-poll timeout.
    req.setTimeout(hookTimeout, () => req.destroy());
    const body = await readBody(req, source.config.maxBytes);
    if (!verify(source.config, source.secret, req.headers, body)) {
      if (count('rejected:' + parsed.data) === 1)
        logger.log('warn', 'relay.hook.rejected', 'Отклонён вебхук с неверной подписью', { source: 'relay', data: { source: parsed.data } });
      throw new HttpError(401);
    }
    // A coarse cap on verified requests bounds parsing; the real quota is per project below.
    if (count('signed:' + parsed.data) > config.hooksPerMinute * 10) throw new HttpError(429);
    let events;
    try { events = parse(source.config, req.headers, json(body)); } catch {
      // A verified sender will not fix a malformed body by retrying: accept and drop it.
      logger.log('warn', 'relay.hook.unsupported', 'Вебхук не распознан и не сохранён', { source: 'relay', data: { source: parsed.data } });
      return send(res, 202, { status: 'ignored' });
    }
    // A replayed signed body older than the retention period would slip past the removed dedupe key.
    const oldest = now() - config.retentionDays * 86_400_000, newest = now() + 86_400_000;
    events = events.filter(event => { const time = Date.parse(event.time); return time >= oldest && time <= newest; });
    if (!events.length) return send(res, 202, { status: 'ignored' });
    // Each project has its own quota (S5-14): a flood of issues in one project, or hooks from
    // projects outside the map, cannot push out the events of another.
    for (const project of new Set(events.map(event => event.project))) {
      if (count('project:' + parsed.data + ':' + project) <= config.hooksPerMinute) continue;
      if (count('limited:' + parsed.data) === 1)
        logger.log('warn', 'relay.hook.limited', 'Превышена частота вебхуков проекта', { source: 'relay', data: { source: parsed.data } });
      throw new HttpError(429);
    }
    const results = events.map(event => queue.append(event));
    const stored = results.filter(item => !item.duplicate).length;
    if (stored) {
      logger.log('info', 'relay.hook.stored', 'Событие поставлено в очередь', {
        source: 'relay', data: { source: parsed.data, count: stored, sequence: Math.max(...results.map(item => item.sequence)) },
      });
      wake();
    }
    send(res, 202, { status: stored ? 'stored' : 'duplicate' });
  }

  async function pull(req: IncomingMessage, res: ServerResponse) {
    const token = authenticate(req);
    const request = relayPullRequest.safeParse(json(await readBody(req, apiLimit)));
    if (!request.success) throw new HttpError(400);
    const consumer = actingAs(token, request.data.consumer);
    if ((pulls.get(consumer) ?? 0) >= pullsPerConsumer) throw new HttpError(429);
    pulls.set(consumer, (pulls.get(consumer) ?? 0) + 1);
    try { await poll(res, consumer, request.data); }
    finally {
      const left = (pulls.get(consumer) ?? 1) - 1;
      if (left) pulls.set(consumer, left); else pulls.delete(consumer);
    }
  }

  async function poll(res: ServerResponse, consumer: string, request: { after: number; limit: number; waitSeconds: number }) {
    const { after, limit, waitSeconds } = request;
    // A cursor ahead of the queue (for example after the relay was restored from a copy)
    // would wait forever: the client must restart from its acknowledged position.
    if (after > queue.latest()) throw new HttpError(409);
    let page = queue.read(consumer, after, limit);
    if (!page.events.length && waitSeconds > 0 && !closing) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); waiters.delete(done); res.off('close', done); resolve(); };
        const timer = setTimeout(done, waitSeconds * 1000);
        waiters.add(done);
        res.once('close', done);
      });
      if (res.destroyed) return;
      page = queue.read(consumer, after, limit);
    }
    send(res, 200, page);
  }

  async function ack(req: IncomingMessage, res: ServerResponse) {
    const token = authenticate(req);
    const request = relayAck.safeParse(json(await readBody(req, apiLimit)));
    if (!request.success) throw new HttpError(400);
    const consumer = actingAs(token, request.data.consumer);
    if (request.data.through > queue.latest()) throw new HttpError(409);
    send(res, 200, { protocol: teamProtocolVersion, acked: queue.ack(consumer, request.data.through) });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (closing) throw new HttpError(503);
    const url = new URL(req.url ?? '/', 'http://relay');
    if (url.search) throw new HttpError(400);
    if (req.method === 'GET' && url.pathname === '/v1/health') return send(res, 200, { protocol: teamProtocolVersion });
    if (req.method !== 'POST') throw new HttpError(405);
    const hookPath = /^\/hooks\/([a-z]+)$/.exec(url.pathname);
    if (hookPath) return hook(req, res, hookPath[1]!);
    if (url.pathname === '/v1/pull') return pull(req, res);
    if (url.pathname === '/v1/ack') return ack(req, res);
    throw new HttpError(404);
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch(error => {
      const status = error instanceof HttpError ? error.status : 500;
      // A request whose client left is not logged; a real failure once per window, so no peer can flood the log.
      if (status === 500 && !req.destroyed && count('failed') === 1)
        logger.log('error', 'relay.failed', 'Ошибка обработки запроса', { source: 'relay' });
      // Drain nothing more from a rejected request.
      if (status === 413) res.setHeader('connection', 'close');
      send(res, status);
    });
  };
  // Long polls hold a request for up to 30 seconds.
  const serverOptions = { requestTimeout: 40_000, headersTimeout: 10_000, maxHeaderSize: 8192 };
  const server = tls ? createHttpsServer({ ...serverOptions, ...tls }, listener) : createHttpServer(serverOptions, listener);
  server.maxConnections = 512;
  // One address cannot take the whole connection pool.
  const perAddress = new Map<string, number>();
  server.on('connection', socket => {
    const address = socket.remoteAddress ?? '';
    const open = (perAddress.get(address) ?? 0) + 1;
    if (open > connectionsPerAddress) { socket.destroy(); return; }
    perAddress.set(address, open);
    socket.once('close', () => {
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left) perAddress.set(address, left); else perAddress.delete(address);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, () => { server.off('error', reject); resolve(); });
  });
  const pruning = setInterval(() => {
    try {
      const removed = queue.prune(config.retentionDays);
      if (removed) logger.log('info', 'relay.pruned', 'Удалены подтверждённые старые события', { source: 'relay', data: { count: removed } });
    } catch { logger.log('error', 'relay.prune.failed', 'Не удалось очистить очередь', { source: 'relay' }); }
  }, 3_600_000);
  pruning.unref();

  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      closing = true;
      clearInterval(pruning);
      wake();
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeIdleConnections();
      await closed;
    },
  };
}
export type Relay = Awaited<ReturnType<typeof startRelay>>;
