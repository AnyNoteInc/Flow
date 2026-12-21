import { randomUUID } from 'node:crypto';
import type { ObservabilityResult } from '@flow/integrations';
import type { SessionLogger } from '@flow/logging';
import type { Storage } from '@flow/db';
import {
  companyAnswer, companyCheckReply, companyQuery, companyQueryConfig, companySecretRequest, observabilityConnection, serviceCheck,
  type ObservabilityConnection, type ObservabilityTool, type ServiceCheck, type ServiceConnection,
} from '@flow/shared';
import { authorizationOf, type CompanyWorker } from './company-sources';
import type { Vault } from './secrets';

interface Options {
  db: Pick<Storage, 'companyConnections'>;
  vault: Pick<Vault, 'resolve'>;
  logs: Pick<SessionLogger, 'log'>;
  fork: () => CompanyWorker;
  /** Beyond the connection's own limit: a process that stays silent this long hung. */
  graceMs?: number;
  parallel?: number;
}
const offline: ObservabilityResult = { ok: false, failure: { error: 'unreachable' } };

/**
 * S6-17.6: the core side of the process that reads Grafana, Elasticsearch and Jaeger for agents. It
 * is not the process that polls and writes: a slow query or a broken answer stops neither. It starts
 * with the first question and again when a connection changes.
 */
export function companyQueries({ db, vault, logs, fork, graceMs = 60_000, parallel = 4 }: Options) {
  let worker: CompanyWorker | undefined;
  let closed = false;
  const waiting = new Map<string, (message?: unknown) => void>();

  function connections() {
    return db.companyConnections.list().flatMap(({ connection }) => {
      const item = observabilityConnection.safeParse(connection);
      return item.success ? [item.data] : [];
    });
  }
  function stop() {
    const child = worker;
    worker = undefined;
    for (const accept of [...waiting.values()]) accept();
    child?.kill();
  }
  function start() {
    const child = fork(), known = connections();
    child.on('message', raw => {
      if (worker !== child || closed) return;
      if (raw === 'network.blocked') {
        logs.log('warn', 'network.blocked', 'Заблокировано подключение не к адресу системы компании', { source: 'connectors' });
        return stop();
      }
      const secret = companySecretRequest.safeParse(raw);
      if (secret.success) {
        const connection = known.find(item => item.name === secret.data.name);
        const answer = connection ? authorizationOf(connection, vault).catch(() => undefined) : Promise.resolve(undefined);
        void answer.then(authorization => {
          if (worker === child) child.postMessage({ type: 'company.secret', id: secret.data.id, ...(authorization && { authorization }) });
        });
        return;
      }
      const id = (raw as { id?: unknown } | null)?.id;
      const accept = typeof id === 'string' ? waiting.get(id) : undefined;
      // The answer to a cancelled question has nobody to take it.
      if (accept) accept(raw);
    });
    child.once('exit', () => { if (worker === child) stop(); });
    worker = child;
    child.postMessage(companyQueryConfig.parse({ type: 'company.config', connections: known }));
    return child;
  }
  function ask(message: { id: string }, limit: number, signal?: AbortSignal) {
    return new Promise<unknown>(resolve => {
      const child = worker ?? start();
      const cancel = () => waiting.get(message.id)?.();
      const timer = setTimeout(stop, limit);
      waiting.set(message.id, answer => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        waiting.delete(message.id);
        resolve(answer);
      });
      signal?.addEventListener('abort', cancel, { once: true });
      try { child.postMessage(message); } catch { stop(); }
    });
  }
  const limitOf = (connection: ObservabilityConnection, requests: number) => connection.limits.timeoutSeconds * 1000 * requests + graceMs;

  return {
    connections,
    async read(connection: ObservabilityConnection, tool: ObservabilityTool, input: object, signal: AbortSignal): Promise<ObservabilityResult> {
      signal.throwIfAborted();
      if (closed) return offline;
      // Several agents may work at once; the company's systems should not feel it.
      if (waiting.size >= parallel) return { ok: false, failure: { error: 'unavailable', retryAfterSeconds: 5 } };
      const id = randomUUID();
      const reply = companyAnswer.safeParse(await ask(companyQuery.parse({ type: 'company.query', id, name: connection.name, tool, input }), limitOf(connection, 3), signal));
      signal.throwIfAborted();
      return reply.success ? reply.data.result : offline;
    },
    /** «Проверить подключение»: every data source, index and service it names. */
    async check(name: string): Promise<ServiceCheck> {
      const connection = connections().find(item => item.name === name);
      if (closed || !connection) throw new Error('Unknown connection');
      const reply = companyCheckReply.safeParse(await ask({ type: 'company.check', id: randomUUID(), name } as { id: string }, limitOf(connection, 30)));
      return reply.success && reply.data.check.name === name ? reply.data.check :
        serviceCheck.parse({ name, result: 'unreachable', checkedAt: new Date().toISOString() });
    },
    /** A saved or removed connection: the process starts again with the new documents. */
    changed(before?: ServiceConnection, after?: ServiceConnection) {
      if (observabilityConnection.safeParse(before ?? after).success) stop();
    },
    stop,
    close() { closed = true; stop(); },
  };
}
export type CompanyQueries = ReturnType<typeof companyQueries>;
