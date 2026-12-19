import { matchesRecording } from './source-receipt';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { MessageChannelMain, powerMonitor, utilityProcess } from 'electron';
import { RetryLater, sourcePoller } from '@flow/integrations';
import { connectorRequest, connectorResponse, relayWorkerRequest, relayWorkerResponse, sourceKind, teamWorkerRequest, teamWorkerResponse,
  type TeamWorkerRequest, type TeamWorkerResponse, type RelayWorkerRequest, type RelayWorkerResponse, type RoutedEvent, type SourceExample, type SourceKind, type SourcePage } from '@flow/shared';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';

type Pending = { source: SourceKind; example?: SourceExample; after: string | null; accept: (value?: SourcePage, retry?: number) => void };
export function startSources(home: string, db: Storage, logs: SessionLogger,
  route: (event: RoutedEvent) => string, status: (source: SourceKind, online: boolean) => void,
  validate: (event: RoutedEvent) => void) {
  let worker: Electron.UtilityProcess | undefined;
  const pending = new Map<string, Pending>();
  // Relay and team core requests share one table: both are keyed by a random id.
  const relayPending = new Map<string, (value?: RelayWorkerResponse | TeamWorkerResponse) => void>();
  // A relay reply that arrives after its timeout is dropped once instead of killing the worker.
  const relayLate = new Set<string>();
  const enabled = new Set<SourceKind>();
  const generation = new Map<SourceKind, number>();
  let asleep = false;
  let closed = false;
  function stop() {
    const child = worker;
    worker = undefined;
    for (const request of pending.values()) request.accept();
    for (const accept of relayPending.values()) accept();
    relayLate.clear();
    child?.kill();
  }
  function spawn() {
    const child = utilityProcess.fork(join(__dirname, 'connectors.cjs'), [], {
      serviceName: 'Flow Connectors', cwd: home, stdio: 'ignore',
      env: { HOME: home, USERPROFILE: home, FLOW_CONNECTOR_MODE: 'replay',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    child.on('message', raw => {
      if (worker !== child || closed) return;
      if (raw === 'network.blocked') {
        logs.log('warn', 'network.blocked', 'Заблокировано внешнее подключение', { source: 'connectors' });
        return stop();
      }
      const teamReply = teamWorkerResponse.safeParse(raw);
      const relayReply = teamReply.success ? teamReply : relayWorkerResponse.safeParse(raw);
      if (relayReply.success) {
        const accept = relayPending.get(relayReply.data.id);
        if (accept) return accept(relayReply.data);
        if (relayLate.delete(relayReply.data.id)) return;
        return stop();
      }
      const message = connectorResponse.safeParse(raw);
      if (!message.success) return stop();
      const reply = message.data;
      const request = pending.get(reply.id);
      if (!request) return stop();
      if (reply.type === 'error') request.accept(undefined, reply.retryAfterSeconds);
      else {
        if (!matchesRecording(request, reply.page)) return stop();
        logs.log('info', 'connector.checked', 'Получена страница событий', {
          source: 'connectors', data: { source: request.source, count: reply.page.issues.length + reply.page.changes.length },
        });
        request.accept(reply.page);
      }
    });
    child.once('exit', () => {
      if (worker !== child) return;
      worker = undefined;
      for (const request of pending.values()) request.accept();
      for (const accept of relayPending.values()) accept();
      relayLate.clear();
      if (!closed) for (const source of enabled) status(source, false);
    });
    worker = child;
    return child;
  }
  function read(source: SourceKind, after: string | null, example?: SourceExample) {
    if (closed || asleep || !enabled.has(source) || [...pending.values()].some(item => item.source === source))
      throw new Error('Source unavailable');
    const id = randomUUID();
    const message = connectorRequest.parse({ type: 'read', id, source, after, example });
    const child = worker ?? spawn();
    return new Promise<SourcePage>((resolve, reject) => {
      const timer = setTimeout(stop, 10_000);
      pending.set(id, { source, after, example, accept(value, retry) {
        clearTimeout(timer);
        pending.delete(id);
        if (!value) return reject(retry ? new RetryLater(retry) : new Error('Connector unavailable'));
        resolve(value);
      } });
      try { child.postMessage(message); } catch { stop(); }
    });
  }
  function relay(input: RelayWorkerRequest) {
    if (closed || asleep) return Promise.resolve(undefined);
    const message = relayWorkerRequest.parse(input);
    return exchange(message.id, message, ((message.type === 'relay.pull' ? message.waitSeconds : 0) + 15) * 1000)
      .then(answer => answer?.type.startsWith('relay.') ? answer as RelayWorkerResponse : undefined);
  }
  /** One request to the team core; undefined when the worker is unavailable or answered late. */
  function team(input: TeamWorkerRequest) {
    if (closed || asleep) return Promise.resolve(undefined);
    const message = teamWorkerRequest.parse(input);
    return exchange(message.id, message, ((message.type === 'team.inbox' ? message.waitSeconds : 0) + 20) * 1000)
      .then(answer => answer?.type.startsWith('team.') ? answer as TeamWorkerResponse : undefined);
  }
  function exchange(id: string, message: RelayWorkerRequest | TeamWorkerRequest, limit: number) {
    const child = worker ?? spawn();
    return new Promise<RelayWorkerResponse | TeamWorkerResponse | undefined>(resolve => {
      const timer = setTimeout(() => {
        relayPending.get(id)?.();
        // The worker answers within its own timeout; a backlog of silent replies means it hung.
        if (relayLate.add(id).size > 8) stop();
      }, limit);
      relayPending.set(id, value => {
        clearTimeout(timer);
        relayPending.delete(id);
        resolve(value);
      });
      try { child.postMessage(message); } catch { stop(); }
    });
  }

  const sources = new Map(sourceKind.options.map(source => [source, sourcePoller({
    source, minutes: 1, cursor: db.cursor(source), read, validate, publish: route,
    checked: () => { if (!closed) status(source, true); },
    onError() {
      if (closed || !enabled.has(source)) return;
      status(source, false);
      logs.log('warn', source + '.poll.failed', 'Опрос прервался. Повторим с последней сохранённой позиции.',
        { source: 'connectors', data: { source } });
    },
  })]));
  function enable(source: SourceKind) {
    if (closed || enabled.has(source)) return;
    enabled.add(source);
    if (!asleep) void sources.get(source)!.resume();
  }
  function disable(source: SourceKind) {
    enabled.delete(source);
    generation.set(source, (generation.get(source) ?? 0) + 1);
    sources.get(source)!.suspend();
  }
  function resume() {
    asleep = false;
    for (const source of enabled) void sources.get(source)!.resume();
  }
  function suspend() {
    asleep = true;
    for (const source of enabled) {
      generation.set(source, (generation.get(source) ?? 0) + 1);
      sources.get(source)!.suspend();
    }
    stop();
  }
  powerMonitor.on('resume', resume);
  powerMonitor.on('suspend', suspend);
  async function sample(example: SourceExample) {
    if (closed || asleep || !enabled.has(example.source)) throw new Error('Unavailable');
    const poller = sources.get(example.source)!;
    const epoch = generation.get(example.source);
    const cursor = db.cursor(example.source);
    if (!cursor.read()) await poller.poll();
    if (closed || asleep || epoch !== generation.get(example.source) || !cursor.read()) throw new Error('No active baseline');
    const ids = await poller.poll(example);
    if (!ids.length) throw new Error('Sample not delivered');
    return ids;
  }
  return {
    enable, disable, sample, relay, team,
    openStream() {
      if (closed || asleep) throw new Error('Worker unavailable');
      const current = worker ?? spawn();
      const { port1, port2 } = new MessageChannelMain();
      try { current.postMessage('comms', [port2]); }
      catch { port1.close(); port2.close(); throw new Error('Port unavailable'); }
      return { port: port1, active: () => !closed && !asleep && current === worker };
    },
    interval(source: SourceKind, value: number) { sources.get(source)!.interval(value); },
    async close() {
      closed = true;
      powerMonitor.off('resume', resume);
      powerMonitor.off('suspend', suspend);
      stop();
      await Promise.all([...sources.values()].map(item => item.close()));
    },
  };
}
