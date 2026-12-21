import { randomUUID } from 'node:crypto';
import { RetryLater, sourcePoller } from '@flow/integrations';
import {
  companyCheckReply, companySecretRequest, companyWorkerConfig, companyWrite, companyWritten, mergeRequest, connectionSecretRefs, connectorRequest, connectorResponse,
  pollableConnection, pollingIdentity, serviceCheck, sourceKind,
  type CompanyComment, type CompanyCommit, type CompanyMergeRequest, type CompanyWrite, type MergeRequest, type WriteFailure,
  type ObservabilityConnection, type PollableConnection, type RoutedEvent, type ServiceCheck, type ServiceConnection, type SourceKind, type SourcePage,
} from '@flow/shared';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';
import { secretFor } from './company-connections';
import type { Vault } from './secrets';

export interface CompanyWorker {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (message: unknown) => void): void;
  once(event: 'exit', done: () => void): void;
  kill(): void;
}
type Reason = Exclude<ServiceCheck['result'], 'ok'>;
/** Why a poll of a company system stopped, for «Настройки» and the journal. */
export class SourceFailure extends Error {
  constructor(readonly reason: Reason | 'offline') { super(reason); }
}
/** GitLab or Jira did not take an approved write (S6-17.4). */
export class WriteRefused extends Error {
  constructor(readonly reason: WriteFailure) { super(reason); }
}
type Written = ReturnType<typeof companyWritten.parse>;
type Draft<T> = T extends unknown ? Omit<T, 'id'> : never;
interface Options {
  db: Pick<Storage, 'cursor' | 'companyConnections'>;
  vault: Pick<Vault, 'resolve'>;
  logs: Pick<SessionLogger, 'log'>;
  fork: () => CompanyWorker;
  status: (source: SourceKind, online: boolean, reason?: Reason) => void;
  readTimeoutMs?: number;
  /** Waits before a write is repeated after a lost answer. */
  retryMs?: readonly number[];
}
type Pending = { source: SourceKind; connection: PollableConnection; accept: (page?: SourcePage, error?: Error) => void };

const kinds = new Set<string>(sourceKind.options);
/** The Authorization value for one request; the token is read from the keychain each time. */
export async function authorizationOf(connection: PollableConnection | ObservabilityConnection, vault: Pick<Vault, 'resolve'>) {
  const read = async (ref: string) => {
    const value = await secretFor(connection, () => vault.resolve(ref, new Set([ref.slice(9, -1)])));
    if (typeof value !== 'string' || !value || /\p{Cc}/u.test(value)) throw new Error('Invalid credential');
    return value;
  };
  if ('auth' in connection && connection.auth.scheme === 'basic') {
    if (connection.auth.user.includes(':')) throw new Error('Invalid user');
    return 'Basic ' + Buffer.from(connection.auth.user + ':' + await read(connection.auth.password), 'utf8').toString('base64');
  }
  const [ref] = Object.values(connectionSecretRefs(connection));
  const token = await read(ref!);
  if (!/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(token)) throw new Error('Invalid token');
  return (connection.kind === 'elasticsearch' ? 'ApiKey ' : 'Bearer ') + token;
}

/** Git over HTTPS to the company GitLab (S6-17.3d1): the token as the password of a Basic header. */
export async function gitAuthorization(connection: PollableConnection, vault: Pick<Vault, 'resolve'>) {
  if (connection.kind !== 'gitlab') throw new Error('Not a GitLab connection');
  return 'Basic ' + Buffer.from('oauth2:' + (await authorizationOf(connection, vault)).slice('Bearer '.length), 'utf8').toString('base64');
}

// S6-17.2: the core side of the connectors process outside the test profile. It sends the process
// the documents of the polled connections, answers its requests for Authorization values, checks
// the pages it returns and runs the pollers of S6-06 over them.
export function companySources({ db, vault, logs, fork, status: initial, readTimeoutMs = 120_000, retryMs = [2000, 10_000] }: Options) {
  let status = initial;
  let worker: CompanyWorker | undefined;
  let config: PollableConnection[] = [];
  let closed = false;
  let asleep = false;
  const pending = new Map<string, Pending>();
  const checks = new Map<string, (check?: ServiceCheck) => void>();
  const writes = new Map<string, (answer?: Written) => void>();
  const enabled = new Set<SourceKind>();
  let pollers: Map<SourceKind, ReturnType<typeof sourcePoller>> | undefined;

  function connections() {
    const items = db.companyConnections.list().map(view => view.connection).filter(item => kinds.has(item.kind));
    return items.map(item => pollableConnection.parse(item));
  }
  function stop() {
    const child = worker;
    worker = undefined;
    for (const request of pending.values()) request.accept(undefined, new SourceFailure('offline'));
    for (const accept of checks.values()) accept();
    for (const accept of writes.values()) accept();
    child?.kill();
  }
  function spawn() {
    const child = fork();
    config = connections();
    child.on('message', raw => {
      if (worker !== child || closed) return;
      if (raw === 'network.blocked') {
        logs.log('warn', 'network.blocked', 'Заблокировано подключение не к адресу системы компании', { source: 'connectors' });
        return stop();
      }
      const secret = companySecretRequest.safeParse(raw);
      if (secret.success) {
        const connection = config.find(item => item.name === secret.data.name);
        const answer = connection ? authorizationOf(connection, vault).catch(() => undefined) : Promise.resolve(undefined);
        void answer.then(authorization => {
          if (worker === child) child.postMessage({ type: 'company.secret', id: secret.data.id, ...(authorization && { authorization }) });
        });
        return;
      }
      const checked = companyCheckReply.safeParse(raw);
      if (checked.success) {
        const accept = checks.get(checked.data.id);
        return accept ? accept(checked.data.check) : stop();
      }
      const written = companyWritten.safeParse(raw);
      if (written.success) {
        const accept = writes.get(written.data.id);
        return accept ? accept(written.data) : stop();
      }
      const message = connectorResponse.safeParse(raw);
      const request = message.success ? pending.get(message.data.id) : undefined;
      if (!message.success || !request) return stop();
      const reply = message.data;
      if (reply.type === 'error') {
        return request.accept(undefined, reply.retryAfterSeconds ? new RetryLater(reply.retryAfterSeconds) :
          new SourceFailure(reply.reason ?? 'unreachable'));
      }
      // A page names its source and links only into the connection's own address.
      const links = Object.values(reply.page.links ?? {});
      if (reply.page.source !== request.source || links.some(link => !link.startsWith(request.connection.origin))) return stop();
      logs.log('info', 'connector.checked', 'Получена страница событий', {
        source: 'connectors', data: { source: request.source, count: reply.page.issues.length + reply.page.changes.length },
      });
      request.accept(reply.page);
    });
    child.once('exit', () => {
      if (worker !== child) return;
      stop();
      if (!closed) for (const source of enabled) status(source, false);
    });
    worker = child;
    child.postMessage(companyWorkerConfig.parse({ type: 'company.config', connections: config }));
    return child;
  }
  function read(source: SourceKind, after: string | null, example?: unknown) {
    if (closed || asleep || !enabled.has(source) || example || [...pending.values()].some(item => item.source === source))
      return Promise.reject(new Error('Source unavailable'));
    const child = worker ?? spawn();
    const connection = config.find(item => item.kind === source);
    if (!connection) return Promise.reject(new SourceFailure('address'));
    const id = randomUUID();
    return new Promise<SourcePage>((resolve, reject) => {
      const timer = setTimeout(stop, readTimeoutMs);
      pending.set(id, { source, connection, accept(page, error) {
        clearTimeout(timer);
        pending.delete(id);
        if (page) resolve(page); else reject(error ?? new SourceFailure('unreachable'));
      } });
      try { child.postMessage(connectorRequest.parse({ type: 'read', id, source, after })); } catch { stop(); }
    });
  }
  /** «Проверить подключение»: through the same process, to the connection's address only. */
  function check(name: string): Promise<ServiceCheck> {
    if (closed) return Promise.reject(new Error('Closed'));
    const child = worker ?? spawn();
    if (!config.some(item => item.name === name)) return Promise.reject(new Error('Not a polled connection'));
    const id = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => checks.get(id)?.(), readTimeoutMs);
      checks.set(id, value => {
        clearTimeout(timer);
        checks.delete(id);
        resolve(value && value.name === name ? value :
          serviceCheck.parse({ name, result: 'unreachable', checkedAt: new Date().toISOString() }));
      });
      try { child.postMessage({ type: 'company.check', id, name }); } catch { stop(); }
    });
  }
  function send(message: CompanyWrite) {
    return new Promise<Written | undefined>(resolve => {
      const child = worker ?? spawn();
      const timer = setTimeout(() => writes.get(message.id)?.(), readTimeoutMs);
      writes.set(message.id, answer => {
        clearTimeout(timer);
        writes.delete(message.id);
        resolve(answer);
      });
      try { child.postMessage(message); } catch { stop(); }
    });
  }
  /**
   * One approved write, repeated after a lost answer: the system keeps the first attempt and the repeat finds it.
   * Jira cannot tell a repeated comment from a new one, so its repeats only look for the first (S6-15).
   */
  async function write(message: Draft<CompanyWrite>, { kind, origin }: Pick<PollableConnection, 'kind' | 'origin'>, signal?: AbortSignal) {
    let confirm = false;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const current = connections().find(item => item.name === message.name);
      if (closed || current?.kind !== kind || current.origin !== origin) throw new WriteRefused('address');
      const answer = await send(companyWrite.parse({ ...message, id: randomUUID(),
        ...(confirm && { input: { ...message.input, confirm: true } }) }));
      if (answer && answer.type !== 'company.refused') return answer;
      const comment = message.type === 'company.comment';
      const reason = answer?.reason ?? (comment ? 'unconfirmed' : 'unreachable');
      confirm ||= comment && reason === 'unconfirmed';
      if (!['unreachable', 'unconfirmed'].includes(reason) || attempt >= retryMs.length) throw new WriteRefused(confirm ? 'unconfirmed' : reason);
      await new Promise(resolve => setTimeout(resolve, retryMs[attempt]));
    }
  }
  function gitlabWriter(connection: Extract<PollableConnection, { kind: 'gitlab' }>) {
    const { name, origin } = connection;
    return {
      async commit(input: CompanyCommit, signal?: AbortSignal): Promise<string> {
        const answer = await write({ type: 'company.commit', name, input }, connection, signal);
        if (answer.type !== 'company.committed') throw new WriteRefused('incompatible');
        return answer.sha;
      },
      async mergeRequest(input: CompanyMergeRequest, signal?: AbortSignal): Promise<MergeRequest> {
        const answer = await write({ type: 'company.mergeRequest', name, input }, connection, signal);
        if (answer.type !== 'company.opened') throw new WriteRefused('incompatible');
        // The link is built from the connection's address, not taken from the answer.
        const { iid, title } = answer.mr;
        return mergeRequest.parse({ iid, title, url: origin + input.project + '/-/merge_requests/' + iid });
      },
    };
  }
  /** A saved or removed connection: the process restarts with the new documents. */
  function changed(before?: ServiceConnection, after?: ServiceConnection) {
    const kind = (before ?? after)?.kind;
    if (!kind || !kinds.has(kind)) return;
    const source = kind as SourceKind;
    const poller = pollers?.get(source);
    poller?.suspend();
    stop();
    if (!after || (before && pollingIdentity(before) !== pollingIdentity(after))) db.cursor(source).reset();
    if (!after) { enabled.delete(source); status(source, false); }
    else if (enabled.has(source) && !asleep) void poller?.resume();
  }
  function start(route: (event: RoutedEvent) => string | undefined, validate: (event: RoutedEvent) => void,
    report?: (source: SourceKind, online: boolean, reason?: Reason) => void) {
    if (pollers) throw new Error('Started');
    if (report) status = report;
    pollers = new Map(sourceKind.options.map(source => [source, sourcePoller({
      source, minutes: 1, cursor: db.cursor(source), read, validate, publish: route,
      // An event that fails the core's checks is skipped and named in the journal, without its content.
      reject: event => logs.log('warn', 'event.rejected', 'Событие не прошло проверку и пропущено', {
        source: 'connectors', data: { source, type: event.eventType } }),
      checked: () => { if (!closed) status(source, true); },
      onError(error) {
        if (closed || !enabled.has(source)) return;
        const reason = error instanceof SourceFailure && error.reason !== 'offline' ? error.reason : undefined;
        status(source, false, reason);
        logs.log('warn', source + '.poll.failed', 'Опрос прервался. Повторим с последней сохранённой позиции.',
          { source: 'connectors', data: { source, ...(reason && { reason }) } });
      },
    })]));
  }
  return {
    start, check, changed, read,
    polled: () => connections().map(item => item.kind as SourceKind),
    /** The saved GitLab connection, its header for git read from the keychain per call (S6-17.3d2), and the approved writes (S6-17.4). */
    gitlab() {
      const found = connections().find((item): item is Extract<PollableConnection, { kind: 'gitlab' }> => item.kind === 'gitlab');
      return found && { connection: found, async authorization() {
        // A run keeps this object for minutes: the saved connection may have another address by now (S6-15).
        const same = () => JSON.stringify(connections().find(item => item.name === found.name)) === JSON.stringify(found);
        if (!same()) throw new WriteRefused('address');
        const value = await gitAuthorization(found, vault);
        if (!same()) throw new WriteRefused('address');
        return value;
      }, ...gitlabWriter(found) };
    },
    /** The saved Jira connection and the approved comment (S6-17.4b). */
    jira() {
      const found = connections().find((item): item is Extract<PollableConnection, { kind: 'jira' }> => item.kind === 'jira');
      return found && { connection: found, async comment(input: CompanyComment): Promise<string> {
        const answer = await write({ type: 'company.comment', name: found.name, input }, found);
        if (answer.type !== 'company.commented') throw new WriteRefused('incompatible');
        return answer.comment;
      } };
    },
    enable(source: SourceKind) {
      if (closed || enabled.has(source) || !pollers) return;
      enabled.add(source);
      if (!asleep) void pollers.get(source)!.resume();
    },
    disable(source: SourceKind) {
      enabled.delete(source);
      pollers?.get(source)!.suspend();
    },
    interval(source: SourceKind, minutes: number) { pollers?.get(source)!.interval(minutes); },
    suspend() {
      asleep = true;
      for (const source of enabled) pollers?.get(source)!.suspend();
      stop();
    },
    resume() {
      asleep = false;
      for (const source of enabled) void pollers?.get(source)!.resume();
    },
    async close() {
      closed = true;
      stop();
      await Promise.all([...pollers?.values() ?? []].map(item => item.close()));
    },
  };
}
export type CompanySources = ReturnType<typeof companySources>;
