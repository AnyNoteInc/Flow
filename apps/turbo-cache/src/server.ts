import { constants } from 'node:fs';
import { link, mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SecretProvider } from '@flow/config';
import { turboArtifactHash, turboArtifactTag, type TurboCacheConfig } from '@flow/shared';

export interface CacheLogger {
  log(level: 'info' | 'warn' | 'error', event: string, msg: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
interface Options {
  config: TurboCacheConfig;
  /** Artifacts live here, one file per hash; created with mode 0700. */
  folder: string;
  secrets: SecretProvider;
  logger: CacheLogger;
  /** Called with every resolved token so logs can redact it. */
  protect?: (value: string) => void;
  now?: () => number;
  /** How long the rest of a refused body is read and dropped; shorter in tests. */
  discardMs?: number;
}

const source = 'turbo-cache';
const minimumToken = 32;
const headLimit = 512;
const eventsLimit = 64 * 1024;
// Behind a port forward every client may share one address, so this is close to the total.
const connectionsPerAddress = 256;
// How much of a refused body is read and dropped before the connection closes.
const discardLimit = 64 * 1024 * 1024;
const hourMs = 3_600_000;
const dayMs = 86_400_000;

class HttpError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
const digest = (value: string) => createHash('sha256').update(value).digest();

/** The TLS key is a secret too: a private regular file, opened without following links. */
async function privateFile(path: string, secret: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (secret && (info.mode & 0o077) !== 0)) throw new Error('Unsafe TLS file');
    return await handle.readFile();
  } finally { await handle.close(); }
}

function send(res: ServerResponse, status: number, body?: unknown) {
  if (res.headersSent) return;
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * Answers a request whose body may still be arriving. Closing a socket with unread data resets it,
 * and the client then sees EPIPE or ECONNRESET instead of the status. So the whole answer goes out
 * first, the rest of the body is dropped chunk by chunk within the limits, and only then the
 * connection closes. Nothing of the body is kept.
 */
function refuse(req: IncomingMessage, res: ServerResponse, status: number, reason: string, discardMs: number) {
  const text = JSON.stringify({ error: { code: reason, message: reason } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', connection: 'close' });
  res.write(text);
  let left = discardLimit;
  const finish = () => {
    clearTimeout(timer);
    req.off('data', drop);
    res.end();
  };
  const drop = (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) finish();
  };
  const timer = setTimeout(finish, discardMs);
  // 'close' follows 'end' and also covers a client that hangs up.
  req.once('close', finish);
  if (req.closed) finish(); else req.on('data', drop);
}

/** Chunks of the body; leaving the loop early keeps the socket, so a refusal can still be sent. */
const chunks = (req: IncomingMessage) => req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;

async function drain(req: IncomingMessage, limit: number) {
  let size = 0;
  for await (const chunk of chunks(req)) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'size');
  }
}

/**
 * Turborepo's remote cache API (v8) for one team: status, artifact download, existence check,
 * upload and events. Every request needs a token; uploads need a write token and a signature.
 * An artifact is written once: a later upload of the same hash is not stored.
 */
export async function startTurboCache(options: Options) {
  const { config, folder, logger } = options;
  const now = options.now ?? Date.now;
  const tokens = await Promise.all(config.tokens.map(async item => {
    const value = await options.secrets.resolve(item.token);
    if (value.length < minimumToken) throw new Error('The cache token ' + item.name + ' is too short');
    options.protect?.(value);
    return { name: item.name, write: item.write, digest: digest(value) };
  }));
  const tls = config.tls && { cert: await privateFile(config.tls.cert, false), key: await privateFile(config.tls.key, true) };
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const maxBytes = config.maxArtifactMiB * 1024 * 1024;
  const maxTotal = config.maxTotalGiB * 1024 * 1024 * 1024;
  const stats = { hits: 0, misses: 0, stored: 0, kept: 0, refused: 0 };

  function caller(req: IncomingMessage) {
    const match = /^Bearer ([\x21-\x7e]{1,512})$/.exec(req.headers.authorization ?? '');
    const presented = match && digest(match[1]!);
    const found = presented && tokens.find(item => timingSafeEqual(item.digest, presented));
    if (!found) throw new HttpError(401, 'token');
    return found;
  }
  function team(url: URL) {
    const slug = url.searchParams.get('slug');
    const id = url.searchParams.get('teamId');
    if (slug !== null ? slug !== config.team : id !== 'team_' + config.team) throw new HttpError(403, 'team');
  }

  async function read(hash: string, res: ServerResponse, body: boolean) {
    const handle = await open(join(folder, hash), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!handle) {
      stats.misses++;
      send(res, 404, { error: { code: 'not_found', message: 'Artifact not found' } });
      return;
    }
    try {
      const info = await handle.stat();
      // A second link exists only for a moment while an upload is placed: that is still a miss.
      if (!info.isFile() || info.nlink !== 1) {
        stats.misses++;
        send(res, 404, { error: { code: 'not_found', message: 'Artifact not found' } });
        return;
      }
      const head = Buffer.alloc(Math.min(headLimit, info.size));
      await handle.read(head, 0, head.length, 0);
      const end = head.indexOf(10);
      if (end < 0) throw new HttpError(500, 'file');
      const meta = JSON.parse(head.subarray(0, end).toString('utf8')) as { tag?: unknown; duration?: unknown };
      const tag = turboArtifactTag.parse(meta.tag);
      const size = info.size - end - 1;
      // The retention period counts from the upload: an artifact nobody can verify (a wrong or
      // rotated key) leaves the cache in time even though turbo keeps asking for it.
      stats.hits++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size, 'x-artifact-tag': tag,
        ...(typeof meta.duration === 'number' ? { 'x-artifact-duration': String(meta.duration) } : {}), 'cache-control': 'no-store' });
      if (!body) { res.end(); return; }
      // pipeline ends on a client that hangs up too, so the handle below is always closed.
      await pipeline(handle.createReadStream({ start: end + 1, autoClose: false }), res);
    } finally { await handle.close(); }
  }

  async function write(hash: string, req: IncomingMessage, res: ServerResponse, who: string) {
    const tag = turboArtifactTag.safeParse(req.headers['x-artifact-tag']);
    // Unsigned artifacts would let any writer feed every reader: they are refused.
    if (!tag.success) throw new HttpError(400, 'signature');
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1) throw new HttpError(411, 'length');
    if (length > maxBytes) throw new HttpError(413, 'size');
    const duration = Number(req.headers['x-artifact-duration']);
    const meta = JSON.stringify({ tag: tag.data, ...(Number.isSafeInteger(duration) && duration >= 0 ? { duration } : {}) }) + '\n';
    const temporary = join(folder, '.upload-' + randomUUID());
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      let size = 0;
      await handle.write(meta);
      for await (const chunk of chunks(req)) {
        size += chunk.length;
        if (size > length) throw new HttpError(413, 'size');
        await handle.write(chunk);
      }
      if (size !== length) throw new HttpError(400, 'length');
      await handle.sync();
      await handle.close();
      // link() fails when the hash exists: the first artifact stays, a later one is dropped.
      try {
        await link(temporary, join(folder, hash));
        stats.stored++;
        logger.log('info', 'cache.stored', 'Артефакт сохранён', { source, data: { hash, bytes: size, token: who } });
        await fit();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        stats.kept++;
        logger.log('info', 'cache.kept', 'Артефакт уже есть, новая копия не сохранена', { source, data: { hash, token: who } });
      }
    } finally {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
    send(res, 202, { urls: [] });
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://cache');
      const path = url.pathname;
      // The container health check: no token, no information.
      if (path === '/v1/health' && req.method === 'GET') return send(res, 200, { ok: true });
      const who = caller(req);
      team(url);
      if (path === '/v8/artifacts/status' && req.method === 'GET') return send(res, 200, { status: 'enabled' });
      if (path === '/v8/artifacts/events' && req.method === 'POST') {
        await drain(req, eventsLimit);
        return send(res, 200, {});
      }
      // Counters for the operator and the stand check; no artifact names.
      if (path === '/v1/stats' && req.method === 'GET') return send(res, 200, stats);
      const match = /^\/v8\/artifacts\/([^/]+)$/.exec(path);
      const hash = match && turboArtifactHash.safeParse(match[1]);
      if (!hash?.success) throw new HttpError(404, 'path');
      if (req.method === 'GET' || req.method === 'HEAD') return await read(hash.data, res, req.method === 'GET');
      if (req.method === 'PUT') {
        if (!who.write) throw new HttpError(403, 'read-only');
        return await write(hash.data, req, res, who.name);
      }
      throw new HttpError(405, 'method');
    })().catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const reason = error instanceof HttpError ? error.reason : 'internal';
      if (status === 401 || status === 403 || status === 400 || status === 411 || status === 413) {
        stats.refused++;
        logger.log('warn', 'cache.refused', 'Запрос к кэшу отклонён', { source, data: { reason, method: req.method ?? '' } });
      } else if (status === 500) logger.log('error', 'cache.failed', 'Ошибка кэша', { source, data: { reason } });
      if (res.headersSent) res.destroy(); else refuse(req, res, status, reason, options.discardMs ?? 5_000);
    });
  };
  // Large artifacts may take minutes to upload.
  const serverOptions = { requestTimeout: 600_000, headersTimeout: 10_000, maxHeaderSize: 8192 };
  const server = tls ? createHttpsServer({ ...serverOptions, ...tls }, listener) : createHttpServer(serverOptions, listener);
  server.maxConnections = 512;
  const perAddress = new Map<string, number>();
  server.on('connection', socket => {
    const address = socket.remoteAddress ?? '';
    const count = (perAddress.get(address) ?? 0) + 1;
    if (count > connectionsPerAddress) { socket.destroy(); return; }
    perAddress.set(address, count);
    socket.once('close', () => {
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left) perAddress.set(address, left); else perAddress.delete(address);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, () => { server.off('error', reject); resolve(); });
  });

  /** Removes artifacts unused for the retention period and uploads left by a crash. */
  async function prune() {
    let removed = 0;
    for (const name of await readdir(folder)) {
      const upload = name.startsWith('.upload-');
      if (!upload && !turboArtifactHash.safeParse(name).success) continue;
      const info = await stat(join(folder, name)).catch(() => undefined);
      if (!info?.isFile()) continue;
      const age = now() - info.mtimeMs;
      if (age > (upload ? hourMs : config.retentionDays * dayMs)) {
        await unlink(join(folder, name)).catch(() => undefined);
        if (!upload) removed++;
      }
    }
    if (removed) logger.log('info', 'cache.pruned', 'Удалены неиспользуемые артефакты', { source, data: { count: removed } });
    return removed;
  }
  /** Over the total limit the oldest uploads go first, so one writer cannot fill the disk. */
  async function fit() {
    const files = [];
    for (const name of await readdir(folder)) {
      if (!turboArtifactHash.safeParse(name).success) continue;
      const info = await stat(join(folder, name)).catch(() => undefined);
      if (info?.isFile()) files.push({ name, size: info.size, time: info.mtimeMs });
    }
    let total = files.reduce((sum, item) => sum + item.size, 0);
    let evicted = 0;
    for (const item of files.sort((a, b) => a.time - b.time)) {
      if (total <= maxTotal) break;
      await unlink(join(folder, item.name)).catch(() => undefined);
      total -= item.size;
      evicted++;
    }
    if (evicted) logger.log('info', 'cache.evicted', 'Кэш превысил предел, удалены старые артефакты', { source, data: { count: evicted } });
    return evicted;
  }
  await prune().catch(() => logger.log('error', 'cache.prune.failed', 'Не удалось очистить кэш', { source }));
  const pruning = setInterval(() => {
    void prune().catch(() => logger.log('error', 'cache.prune.failed', 'Не удалось очистить кэш', { source }));
  }, 3_600_000);
  pruning.unref();

  return {
    port: (server.address() as AddressInfo).port,
    prune,
    fit,
    stats: () => ({ ...stats }),
    async close() {
      clearInterval(pruning);
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeIdleConnections();
      await closed;
    },
  };
}
export type TurboCache = Awaited<ReturnType<typeof startTurboCache>>;
