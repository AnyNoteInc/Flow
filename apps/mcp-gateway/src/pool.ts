import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { PeerTarget, UpstreamAnswer, UpstreamRequest } from '@flow/shared';
import { z } from 'zod';
import { ConnectionError, serverNetwork, type ServerNetwork } from './network.js';
import { ProgramTransport } from './program.js';
import { initialize, serverFetch, signIn, wanted } from './sign-in.js';

const maxConnections = 64;
const maxTools = 1024;
const idle = 30 * 60_000;
// One tool that breaks the protocol must not hide the others: the core judges each of them.
const toolPage = z.looseObject({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });
const toolResult = z.looseObject({});

type Connection = {
  opening: Promise<void>; client?: Client; http?: StreamableHTTPClientTransport; network?: ServerNetwork; program?: ProgramTransport;
  calls: number; used: number;
  /** What the server wants from the person when it lets nobody in. */
  refused?: (signal: AbortSignal) => Promise<'signIn' | 'rejected' | 'key'>;
  /** Why it is over. */
  gone?: ConnectionError;
};
export type PoolEvents = {
  session?: (connection: string, session: string) => void;
  changed?: (connection: string) => void;
  /** A program began or ended. */
  program?: (pid: number, running: boolean) => void;
};
type Turn = {
  signal: AbortSignal;
  /** The last word of the core before the call leaves. */
  confirm: () => Promise<boolean>;
  browser: (url: string) => void;
};

const httpStatus = (error: unknown) => error instanceof StreamableHTTPError || error instanceof SseError ? error.code :
  Number(/\(HTTP (\d{3})\)/.exec(error instanceof Error ? error.message : '')?.[1]) || undefined;
const timedOut = (error: unknown) => (error instanceof McpError && error.code === Number(ErrorCode.RequestTimeout)) ||
  (error instanceof DOMException && error.name === 'TimeoutError');
/** The SDK sends no message of a server with a code of its own: these two are its own. */
const ownError = (error: McpError) => [ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed].map(Number).includes(error.code);

/**
 * Connections to the servers of the person (S8-06): one per server and version of its declaration, opened by the core only.
 * Keys live in `PeerTarget` and leave it for the program or the address they belong to.
 */
export function upstreamPool({ loopback = false, events = {} }: { loopback?: boolean; events?: PoolEvents } = {}) {
  const connections = new Map<string, Connection>();
  let closed = false;

  async function explain(connection: Connection, error: unknown): Promise<ConnectionError> {
    if (connection.gone) return connection.gone;
    if (error instanceof ConnectionError) return error;
    if (connection.program?.failure) return connection.program.failure;
    if (timedOut(error)) return new ConnectionError('timeout', undefined, true);
    const status = httpStatus(error);
    if (connection.refused && status === 401) return new ConnectionError(await connection.refused(AbortSignal.timeout(20_000)));
    if (status && status > 0) return new ConnectionError('http', 'HTTP ' + status, status >= 500);
    // The SSE client hides what happened to the network.
    return connection.network?.failure() ?? new ConnectionError('protocol', undefined, true);
  }

  /** `connection`: late news of an old connection may not end the next one. */
  async function drop(id: string, reason?: ConnectionError, connection = connections.get(id)) {
    if (!connection || connections.get(id) !== connection) return;
    connections.delete(id);
    connection.gone ??= reason ?? new ConnectionError('stale');
    // A polite goodbye may not hold anybody up.
    if (connection.http?.sessionId && !reason) await Promise.race([connection.http.terminateSession().catch(() => { /* It forgets by itself. */ }),
      new Promise(resolve => { setTimeout(resolve, 1000).unref(); })]);
    await connection.client?.close().catch(() => { /* Already closed. */ });
    // The client forgets a program that did not start properly.
    await connection.program?.close();
    connection.network?.close();
  }

  async function connect(id: string, connection: Connection, target: PeerTarget, timeout: number) {
    const signal = AbortSignal.timeout(timeout);
    const attempt = async (transport: Transport) => {
      const client = new Client(initialize.clientInfo, { capabilities: initialize.capabilities });
      connection.client = client;
      client.onerror = () => { /* Every request reports its own error. */ };
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => { events.changed?.(id); });
      let stop: (() => void) | undefined;
      try {
        await Promise.race([client.connect(transport, { signal, timeout }), new Promise<never>((_, reject) => {
          stop = () => { reject(new ConnectionError('timeout')); };
          signal.addEventListener('abort', stop, { once: true });
        })]);
      } catch (error) {
        await client.close().catch(() => { /* Already closed. */ });
        throw signal.aborted ? new ConnectionError('timeout') : error;
      } finally { if (stop) signal.removeEventListener('abort', stop); }
      client.onclose = () => { void drop(id, connection.program?.failure ?? new ConnectionError('refused', undefined, true), connection); };
    };
    if (target.transport === 'stdio') {
      connection.program = new ProgramTransport(target, undefined, events.program);
      await attempt(connection.program);
      return;
    }
    const url = new URL(target.url);
    const network = connection.network = serverNetwork(target.url, { loopback, broken: error => { void drop(id, error, connection); } });
    const known = target.session !== undefined || Object.keys(target.headers).length > 0;
    connection.refused = async within => target.session !== undefined ? 'signIn' : known ? 'rejected' : wanted(network, target.url, within);
    const send = serverFetch(network, target.url, target.headers, target.session, session => { events.session?.(id, session); });
    try {
      connection.http = new StreamableHTTPClientTransport(url, { fetch: send });
      await attempt(connection.http);
    } catch (error) {
      connection.http = undefined;
      const status = httpStatus(error);
      if (status === 403 && known) throw new ConnectionError(await connection.refused(signal));
      // Servers of the older protocol answer a POST so.
      if (!status || ![400, 404, 405, 415].includes(status)) throw error;
      try { await attempt(new SSEClientTransport(url, { fetch: send })); } catch (older) { throw httpStatus(older) === 401 ? older : error; }
    }
  }

  async function open(id: string, target: PeerTarget, timeout: number) {
    let connection = connections.get(id);
    if (!connection) {
      if (connections.size >= maxConnections) {
        const [oldest] = [...connections].filter(([, item]) => !item.calls).sort(([, a], [, b]) => a.used - b.used);
        if (!oldest) throw new ConnectionError('limit');
        await drop(oldest[0]);
      }
      const fresh: Connection = { opening: Promise.resolve(), calls: 0, used: Date.now() };
      connection = fresh;
      connections.set(id, fresh);
      fresh.opening = connect(id, fresh, target, timeout).catch(async (error: unknown) => {
        const reason = await explain(fresh, error);
        await drop(id, reason, fresh);
        throw reason;
      });
    }
    await connection.opening;
    return connection;
  }

  async function tools(connection: Connection, timeout: number, signal: AbortSignal) {
    const found: unknown[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      let page: z.infer<typeof toolPage>;
      try {
        page = await connection.client!.request({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, toolPage, { timeout, signal });
      } catch (error) {
        // A server of prompts or resources only.
        if (error instanceof McpError && error.code === Number(ErrorCode.MethodNotFound)) return found;
        throw error;
      }
      found.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor !== undefined && seen.has(cursor)) break;
      seen.add(cursor ?? '');
    } while (cursor !== undefined && found.length < maxTools);
    return found.slice(0, maxTools);
  }

  async function call(id: string, request: Extract<UpstreamRequest, { kind: 'call' }>, { signal, confirm }: Turn): Promise<UpstreamAnswer> {
    const connection = connections.get(id);
    if (!connection?.client) return { type: 'cold' };
    await connection.opening;
    if (!await confirm() || signal.aborted) return { type: 'failed', reason: 'stale' };
    if (connections.get(id) !== connection) return { type: 'cold' };
    try {
      const data = await connection.client.request({ method: 'tools/call', params: { name: request.name, arguments: request.arguments } }, toolResult,
        { timeout: request.timeout, signal });
      return { type: 'result', data };
    } catch (error) {
      // The answer of the server itself: the model can correct its question.
      if (error instanceof McpError && !ownError(error)) return { type: 'result',
        data: { isError: true, content: [{ type: 'text', text: error.message.replace(/^(?:MCP error -?\d+: )+/, '') }] } };
      if (httpStatus(error) === 404 && connection.http?.sessionId) {
        await drop(id, new ConnectionError('refused'), connection);
        return { type: 'cold' };
      }
      const { reason, detail, sent } = await explain(connection, error);
      return { type: 'failed', reason, ...(detail && { detail }), ...(sent && { dispatched: true }) };
    }
  }

  async function answer(request: UpstreamRequest, turn: Turn): Promise<UpstreamAnswer> {
    const { connection: id, timeout } = request;
    if (request.kind === 'signIn') {
      const network = serverNetwork(request.url, { loopback });
      const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(timeout)]);
      try { return { type: 'signedIn', session: await signIn(network, { url: request.url, scope: request.scope, signal, open: turn.browser }) }; } finally { network.close(); }
    }
    if (request.kind !== 'open' && !connections.has(id)) return { type: 'cold' };
    const connection = request.kind === 'open' ? await open(id, request.target, timeout) : connections.get(id)!;
    connection.calls++;
    try {
      if (request.kind === 'call') return await call(id, request, turn);
      await connection.opening;
      return { type: 'tools', tools: await tools(connection, timeout, turn.signal) };
    } catch (error) {
      throw await explain(connection, error);
    } finally { connection.calls--; connection.used = Date.now(); }
  }

  const sweep = setInterval(() => {
    for (const [id, item] of connections) if (!item.calls && Date.now() - item.used > idle) void drop(id);
  }, 60_000);
  sweep.unref();
  return {
    async request(request: UpstreamRequest, turn: Turn): Promise<UpstreamAnswer> {
      if (closed) return { type: 'failed', reason: 'gateway' };
      try { return await answer(request, turn); } catch (error) {
        const failed = error instanceof ConnectionError ? error : new ConnectionError(timedOut(error) ? 'timeout' : 'protocol');
        return { type: 'failed', reason: failed.reason, ...(failed.detail && { detail: failed.detail.slice(0, 2000) }) };
      }
    },
    release: (id: string) => drop(id),
    async close() {
      closed = true;
      clearInterval(sweep);
      await Promise.all([...connections.keys()].map(id => drop(id, new ConnectionError('gateway'))));
    },
  };
}
export type UpstreamPool = ReturnType<typeof upstreamPool>;
