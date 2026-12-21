import { randomUUID } from 'node:crypto';
import {
  companyAnswer, companyCheckReply, companyQueryRequest, companyWorkerRequest, companyWritten, connectorRequest, connectorResponse,
  type CompanyWrite, type ObservabilityConnection, type PollableConnection, type ServiceCheck, type SourceKind, type WriteFailure,
} from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure, type ApiTransport } from './company-api.js';
import { checkConnection } from './company-check.js';
import { gitlabApi } from './company-gitlab.js';
import { jiraApi } from './company-jira.js';
import { companyHttp } from './company-http.js';
import { readObservability } from './company-observability.js';
import { companyReader, type CompanyReader } from './company-poll.js';
import { endpointOf, guardNetwork } from './local-network.js';

export interface WorkerPort {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
}
type Connected = PollableConnection | ObservabilityConnection;
interface Options {
  /** Tests give their own transport; the process uses companyHttp to each connection's address. */
  transport?: (connection: Connected, authorization: () => Promise<string>) => ApiTransport;
  /** Tests run without the socket guard: it is process-wide. */
  guard?: boolean;
  /** The test profile reaches loopback servers only, whatever a connection names. */
  loopback?: boolean;
  secretTimeoutMs?: number;
}

type Result = ServiceCheck['result'];
function reasonOf(error: unknown): Exclude<Result, 'ok'> {
  if (!(error instanceof ApiFailure)) return 'incompatible';
  switch (error.kind) {
    case 'address': case 'certificate': case 'credentials': case 'permissions': case 'unreachable': return error.kind;
    case 'unavailable': return 'unreachable';
    default: return 'incompatible';
  }
}

/** S6-17.4: one approved write to the company GitLab or Jira, only into a project the connection names. */
async function write(message: CompanyWrite, connection: PollableConnection | undefined, transport: (connection: PollableConnection) => ApiTransport) {
  const { id } = message;
  try {
    if (message.type === 'company.comment') {
      const { key, digest, ...input } = message.input;
      if (connection?.kind !== 'jira' || !connection.projects.includes(input.issue.slice(0, input.issue.lastIndexOf('-')))) throw new ApiFailure('address');
      const comment = await jiraApi(transport(connection)).comment({ ...input, approval: { key, digest } });
      return companyWritten.parse({ type: 'company.commented', id, comment: comment.id });
    }
    const { input } = message;
    if (connection?.kind !== 'gitlab' || !connection.projects.includes(input.project)) throw new ApiFailure('address');
    const api = gitlabApi(transport(connection));
    const project = await api.project(input.project);
    if (message.type === 'company.commit') {
      const { sha } = await api.commit({ ...message.input, project });
      return companyWritten.parse({ type: 'company.committed', id, sha });
    }
    const { mr } = await api.openMergeRequest({ ...message.input, project });
    return companyWritten.parse({ type: 'company.opened', id, mr });
  } catch (error) {
    const reason: WriteFailure = error instanceof RetryLater ? 'unreachable' :
      error instanceof ApiFailure && (error.kind === 'conflict' || error.kind === 'unconfirmed') ? error.kind : reasonOf(error);
    return companyWritten.parse({ type: 'company.refused', id, reason });
  }
}

/** What every process of company systems shares: its only addresses, and the token asked for on each request. */
function companyNetwork(port: WorkerPort, options: Options) {
  const allowed = new Set<string>();
  const secrets = new Map<string, (value?: string) => void>();
  const blocked = () => port.postMessage('network.blocked');
  // Names under .localhost never leave the computer (RFC 6761).
  const local = (host: string) => host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.endsWith('.localhost');
  const release = options.guard === false ? () => undefined : guardNetwork((host, number) => allowed.has(host + ':' + number) && (!options.loopback || local(host)), blocked);

  function authorization(name: string) {
    return () => new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => answer(), options.secretTimeoutMs ?? 10_000);
      function answer(value?: string) {
        clearTimeout(timer);
        secrets.delete(id);
        if (value) resolve(value); else reject(new ApiFailure('credentials'));
      }
      secrets.set(id, answer);
      port.postMessage({ type: 'company.secret', id, name });
    });
  }
  return {
    release,
    secret({ id, authorization: value }: { id: string; authorization?: string }) { secrets.get(id)?.(value); },
    transportOf(connection: Connected): ApiTransport {
      const ask = authorization(connection.name);
      if (options.transport) return options.transport(connection, ask);
      const { origin, ca } = connection, limits = 'limits' in connection ? connection.limits : undefined;
      return companyHttp({ origin, ...(ca && { ca }), ...(!(connection.kind === 'jaeger' && !connection.token) && { authorization: ask }),
        ...(limits && { timeoutMs: limits.timeoutSeconds * 1000, maxBytes: limits.maxBytes }) });
    },
    allow(next: readonly Connected[]) {
      allowed.clear();
      for (const connection of next) {
        const { host, port: number } = endpointOf(connection.origin);
        allowed.add(host + ':' + number);
      }
    },
  };
}

// S6-17.2: the connectors process outside the test profile. It reads the company's Sentry,
// GitLab and Jira with the readers of S6-06 through the transport of S6-08, and writes an approved
// change to GitLab and an approved comment to Jira (S6-17.4). Sockets open only to
// the hosts and ports of the configured connections. The Authorization value comes from the core
// for each request and is not kept here.
export function companyWorker(port: WorkerPort, options: Options = {}) {
  let connections: PollableConnection[] = [];
  let readers = new Map<SourceKind, CompanyReader>();
  const network = companyNetwork(port, options), { transportOf } = network;
  function configure(next: PollableConnection[]) {
    connections = next;
    network.allow(next);
    readers = new Map(next.map(connection => [connection.kind, companyReader(connection, { transport: transportOf(connection) })]));
  }

  port.on('message', ({ data }) => {
    const parsed = companyWorkerRequest.safeParse(data);
    if (parsed.success) {
      const message = parsed.data;
      if (message.type === 'company.config') return configure(message.connections);
      if (message.type === 'company.secret') return network.secret(message);
      const connection = connections.find(item => item.name === message.name);
      if (message.type !== 'company.check') return void write(message, connection, transportOf).then(reply => port.postMessage(reply));
      const checked = connection ? checkConnection(connection, transportOf(connection)) : Promise.resolve(undefined);
      void checked.then(check => check && port.postMessage(companyCheckReply.parse({ type: 'company.checked', id: message.id, check })));
      return;
    }
    const request = connectorRequest.safeParse(data);
    if (!request.success) return;
    const { id, source, after, example } = request.data;
    const read = readers.get(source);
    if (!read || example) return port.postMessage(connectorResponse.parse({ type: 'error', id, reason: 'address' }));
    void read(after).then(
      page => port.postMessage(connectorResponse.parse({ type: 'page', id, page })),
      error => port.postMessage(connectorResponse.parse(error instanceof RetryLater
        ? { type: 'error', id, retryAfterSeconds: Math.min(3600, Math.max(1, Math.ceil(error.seconds))) }
        : { type: 'error', id, reason: reasonOf(error) })),
    );
  });
  return { close: network.release };
}

/** S6-17.6: Grafana, Elasticsearch and Jaeger for agents. Only reads, apart from polling and approved writes. */
export function companyQueryWorker(port: WorkerPort, options: Options = {}) {
  let connections: ObservabilityConnection[] = [];
  const network = companyNetwork(port, options);
  port.on('message', ({ data }) => {
    const parsed = companyQueryRequest.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === 'company.config') { connections = message.connections; return network.allow(connections); }
    if (message.type === 'company.secret') return network.secret(message);
    const connection = connections.find(item => item.name === message.name);
    if (!connection) return;
    const transport = network.transportOf(connection), { id } = message;
    if (message.type === 'company.check') return void checkConnection(connection, transport)
      .then(check => port.postMessage(companyCheckReply.parse({ type: 'company.checked', id, check })));
    void readObservability(connection, transport, message.tool, message.input)
      .then(result => port.postMessage(companyAnswer.parse({ type: 'company.answer', id, result })));
  });
  return { close: network.release };
}
