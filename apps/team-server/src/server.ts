import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TeamDevice, TeamStore } from '@flow/db';
import { teamDecision, teamDeviceRelayAck, teamDeviceRelayPull, teamEnrollRequest, teamInboxPage, teamProtocolVersion, teamServerConfig,
  type TeamServerConfig } from '@flow/shared';
import type { TeamInboxService } from './inbox.js';
import type { TeamOverviews } from './overview.js';
import type { RelayClient } from './relay.js';
import { PublicationError, type Publications } from './publications.js';

export interface TeamLogger {
  log(level: 'info' | 'warn' | 'error', event: string, msg: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
interface Options {
  config: TeamServerConfig;
  store: TeamStore;
  publications: Publications;
  inbox?: TeamInboxService;
  /** Slots and runs for desktops (S5-10). */
  overview?: TeamOverviews;
  /** Relay events for personal workflows of enrolled desktops, pulled as device-<id> (S5-15). */
  relay?: RelayClient;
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
// A user publishes after approving a card; more than this in a minute is a loop or a stolen token (S5-14).
const publishPerMinute = 10;
const connectionsPerAddress = 32;
const requestTimeout = 15_000;
// A long poll waits up to 25 s after the request arrived (requestTimeout covers only receiving it); two per device.
const longPollSeconds = 25;
const pollsPerDevice = 2;
// Long polls the core holds open to the relay on behalf of devices, all devices together (S5-15).
const relayPollsTotal = 128;
const pageSize = 50;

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

  // Addresses in the log are keyed per process: an unsalted hash of an IPv4 address is reversed in seconds (S5-14).
  const addressKey = randomBytes(32);
  const windows = new Map<string, { start: number; count: number }>();
  const polls = new Map<string, number>();
  const relayPolls = new Set<string>();
  // The relay's answer to the core is not the device's: its own refusals become "try later".
  function relayRefusal(status: number): never {
    throw new HttpError(status === 409 || status === 400 ? status : 503);
  }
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
        const from = createHmac('sha256', addressKey).update(address).digest('hex').slice(0, 12);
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
    if (route === 'GET /v1/runs') {
      if (!options.overview) throw new HttpError(404);
      return send(res, 200, await options.overview(device.user.id));
    }
    if (route === 'POST /v1/publications') {
      if (count('publish:' + device.user.id) > publishPerMinute) throw new HttpError(429);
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
    if (req.method === 'GET' && url.pathname === '/v1/inbox') {
      if (!options.inbox) throw new HttpError(404);
      const after = Number(url.searchParams.get('after') ?? '0');
      const wait = Number(url.searchParams.get('wait') ?? '0');
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(wait) || wait < 0 || wait > longPollSeconds) throw new HttpError(400);
      let items = store.inbox.page(device.user.id, after, pageSize);
      if (!items.length && wait) {
        const open = (polls.get(device.id) ?? 0) + 1;
        if (open > pollsPerDevice) throw new HttpError(429);
        polls.set(device.id, open);
        const left = new AbortController();
        res.once('close', () => left.abort());
        try { await options.inbox.wait(wait * 1000, left.signal); } finally {
          const rest = (polls.get(device.id) ?? 1) - 1;
          if (rest) polls.set(device.id, rest); else polls.delete(device.id);
        }
        // A device revoked during the wait gets nothing that appeared meanwhile.
        if (authenticate(req).id !== device.id) throw new HttpError(401);
        items = store.inbox.page(device.user.id, after, pageSize);
      }
      return send(res, 200, teamInboxPage.parse({ items, next: items.at(-1)?.sequence ?? after, more: items.length === pageSize }));
    }
    if (route === 'POST /v1/inbox/decisions') {
      if (!options.inbox) throw new HttpError(404);
      const command = teamDecision.safeParse(await json(req));
      if (!command.success) throw new HttpError(400);
      // A decision addressed to another server is refused, never applied here.
      if (command.data.server !== store.server) throw new HttpError(409);
      // The run must still wait in n8n: a card of an ended or aged run expires instead.
      let left = false;
      res.once('close', () => { if (!res.writableFinished) left = true; });
      const state = await options.inbox.check(command.data.decision.id, device.user.id);
      if (state === 'unavailable') throw new HttpError(503);
      // A device revoked while n8n was asked decides nothing (S5-14).
      if (!left && authenticate(req).id !== device.id) throw new HttpError(401);
      // A desktop that gave up while n8n was asked shows the decision as not sent: it is not stored.
      if (left) {
        logger.log('warn', 'team.inbox.left', 'Решение не сохранено: устройство не дождалось ответа', { source: 'team-server',
          data: { card: command.data.decision.id, device: device.id } });
        return;
      }
      const result = state === undefined ? { ok: false as const, reason: 'unknown' as const } : state === 'stale' ? { ok: false as const, reason: 'stale' as const } :
        store.inbox.decide({ ...command.data.decision, user: device.user.id, device: device.id, startedAfter: options.inbox.startedAfter() });
      if (!result.ok) {
        logger.log('warn', 'team.inbox.refused', 'Решение не принято', { source: 'team-server',
          data: { card: command.data.decision.id, reason: result.reason, device: device.id } });
        throw new HttpError(result.reason === 'unknown' ? 404 : 409);
      }
      const card = result.card;
      logger.log('info', 'team.inbox.decided', 'Решение по карточке команды', { source: 'team-server',
        data: { card: card.id, run: card.runId, status: card.status, version: card.version, device: device.id } });
      options.inbox.changed();
      void options.inbox.resume();
      return send(res, 200, card);
    }
    if (route === 'POST /v1/relay/pull') {
      if (!options.relay) throw new HttpError(404);
      const request = teamDeviceRelayPull.safeParse(await json(req));
      if (!request.success) throw new HttpError(400);
      if (relayPolls.has(device.id)) throw new HttpError(429);
      // Every device poll holds a connection to the relay, which also takes the webhooks: bounded for all devices.
      if (relayPolls.size >= relayPollsTotal) throw new HttpError(503);
      relayPolls.add(device.id);
      // A device that hangs up does not keep the core's request to the relay open.
      const left = new AbortController();
      res.once('close', () => left.abort());
      let answer: Awaited<ReturnType<RelayClient['pull']>>;
      try {
        answer = await options.relay.pull('device-' + device.id, request.data.after, request.data.limit, request.data.waitSeconds, left.signal);
      } catch { throw new HttpError(503); } finally { relayPolls.delete(device.id); }
      // A device revoked during the long poll gets nothing that arrived meanwhile.
      if (authenticate(req).id !== device.id) throw new HttpError(401);
      return 'page' in answer ? send(res, 200, answer.page) : relayRefusal(answer.status);
    }
    if (route === 'POST /v1/relay/ack') {
      if (!options.relay) throw new HttpError(404);
      const request = teamDeviceRelayAck.safeParse(await json(req));
      if (!request.success) throw new HttpError(400);
      let answer: { status: number };
      try { answer = await options.relay.ack('device-' + device.id, request.data.through); } catch { throw new HttpError(503); }
      return answer.status === 200 ? send(res, 200, { acked: request.data.through }) : relayRefusal(answer.status);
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
      // Waiting inbox polls answer with what they have instead of holding the shutdown for 25 s.
      options.inbox?.changed();
      await publications.idle();
      server.closeAllConnections();
      await closed;
    },
  };
}
export type TeamServer = Awaited<ReturnType<typeof startTeamServer>>;
