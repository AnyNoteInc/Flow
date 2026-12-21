import { z } from 'zod';
import { serviceCheck, type ObservabilityConnection, type PollableConnection, type ServiceCheck } from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure, call, type ApiRequest, type ApiTransport } from './company-api.js';
import { gitlabApi } from './company-gitlab.js';
import { sourceType } from './company-observability.js';

// «Проверить подключение» (S6-09). Each check first makes sure the address answers as the system
// it claims to be, then that the token is accepted, then that every listed project is open to it.
// A portal or another service at the address is "address", not "token": that is what to fix.
type Result = ServiceCheck['result'];
class Stop extends Error { constructor(readonly result: Result, readonly subject?: string) { super(result); } }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The first request: an HTML page or a foreign JSON at the address means the address is wrong. */
async function identify(transport: ApiTransport, request: ApiRequest, looksRight: (body: unknown) => boolean) {
  const response = await transport(request);
  if (response.status === 401 && isObject(response.body)) throw new Stop('credentials');
  if (!isObject(response.body) && !Array.isArray(response.body)) throw new Stop('address');
  if (response.status === 403) throw new Stop('permissions');
  if (response.status >= 200 && response.status < 300 && !looksRight(response.body)) throw new Stop('address');
  return call(transport, request);
}
function resultOf(error: unknown): Result {
  if (error instanceof RetryLater) return 'unreachable';
  if (!(error instanceof ApiFailure)) return 'incompatible';
  switch (error.kind) {
    case 'address': case 'certificate': case 'credentials': case 'permissions': case 'unreachable': return error.kind;
    case 'unavailable': return 'unreachable';
    default: return 'incompatible';
  }
}
/** A project the token cannot see is reported as closed to it: Jira and GitLab answer 404 for both. */
async function project<T>(subject: string, read: () => Promise<T>) {
  try { return await read(); } catch (error) {
    const result = resultOf(error);
    throw new Stop(result === 'address' ? 'permissions' : result, subject);
  }
}

async function jira(connection: Extract<PollableConnection, { kind: 'jira' }>, transport: ApiTransport) {
  await identify(transport, { path: 'rest/api/2/serverInfo', query: [] }, body => isObject(body) && 'version' in body && 'deploymentType' in body);
  await call(transport, { path: 'rest/api/2/myself', query: [] });
  for (const key of connection.projects) {
    const response = await project(key, () => call(transport, { path: 'rest/api/2/mypermissions', query: [
      ['projectKey', key], ['permissions', 'BROWSE_PROJECTS,ADD_COMMENTS']] }));
    const granted = z.looseObject({ permissions: z.record(z.string(), z.looseObject({ havePermission: z.boolean() })) }).safeParse(response.body);
    if (!granted.success) throw new Stop('incompatible', key);
    if (!granted.data.permissions.BROWSE_PROJECTS?.havePermission || !granted.data.permissions.ADD_COMMENTS?.havePermission)
      throw new Stop('permissions', key);
  }
}
async function sentry(connection: Extract<PollableConnection, { kind: 'sentry' }>, transport: ApiTransport) {
  const base = `api/0/organizations/${connection.organization}/`;
  await identify(transport, { path: 'api/0/', query: [] }, body => isObject(body) && 'version' in body);
  await call(transport, { path: base, query: [] });
  const listed = await call(transport, { path: base + 'projects/', query: [['per_page', '100']] });
  const projects = z.array(z.looseObject({ id: z.string(), slug: z.string() })).safeParse(listed.body);
  if (!projects.success) throw new Stop('incompatible');
  for (const slug of connection.projects) {
    const found = projects.data.find(item => item.slug === slug);
    if (!found) throw new Stop('permissions', slug);
    await project(slug, () => call(transport, { path: base + 'issues/', query: [['project', found.id], ['limit', '1']] }));
  }
}
async function gitlab(connection: Extract<PollableConnection, { kind: 'gitlab' }>, transport: ApiTransport) {
  await identify(transport, { path: 'api/v4/version', query: [] }, body => isObject(body) && 'version' in body);
  const api = gitlabApi(transport);
  for (const path of connection.projects) await project(path, () => api.project(path));
}

type Of<K extends ObservabilityConnection['kind']> = Extract<ObservabilityConnection, { kind: K }>;
// S6-17.6: what the agents' tools need, and nothing more: every data source, index and service the connection names.
async function grafana(connection: Of<'grafana'>, transport: ApiTransport) {
  await identify(transport, { path: 'api/health', query: [] }, body => isObject(body) && 'database' in body);
  await call(transport, { path: 'api/search', query: [['type', 'dash-db'], ['limit', '1']] });
  for (const uid of connection.datasources) {
    if (await project(uid, () => sourceType(transport, uid)) !== 'prometheus') throw new Stop('incompatible', uid);
  }
}
async function elasticsearch(connection: Of<'elasticsearch'>, transport: ApiTransport) {
  // A key that may only read its indices cannot ask for the cluster's name: an empty search answers for both.
  for (const pattern of connection.indices) {
    const subject = pattern.replace(/[._*-]+$/, '');
    const response = await identify(transport, { path: pattern.replaceAll('*', '%2A') + '/_search', method: 'POST',
      query: [['ignore_unavailable', 'true'], ['allow_no_indices', 'true']], body: { size: 0 } }, body => isObject(body) && 'hits' in body && '_shards' in body)
      .catch(error => { throw error instanceof Stop && error.result === 'permissions' ? new Stop('permissions', subject) : error; });
    // A pattern that matches nothing is a typo more often than an empty log.
    const shards = z.looseObject({ _shards: z.looseObject({ total: z.number() }) }).safeParse(response.body);
    if (!shards.success || !shards.data._shards.total) throw new Stop('permissions', subject);
  }
}
async function jaeger(connection: Of<'jaeger'>, transport: ApiTransport) {
  const response = await identify(transport, { path: 'api/services', query: [] }, body => isObject(body) && 'data' in body);
  const known = z.looseObject({ data: z.array(z.string()).nullable() }).safeParse(response.body);
  if (!known.success) throw new Stop('incompatible');
  const missing = connection.services.find(service => !known.data.data?.includes(service));
  if (missing) throw new Stop('permissions', missing.replaceAll(':', '-'));
}

export async function checkConnection(connection: PollableConnection | ObservabilityConnection, transport: ApiTransport, now = Date.now()): Promise<ServiceCheck> {
  const done = (result: Result, subject?: string) =>
    serviceCheck.parse({ name: connection.name, result, checkedAt: new Date(now).toISOString(), ...(subject && { subject }) });
  try {
    if (connection.kind === 'jira') await jira(connection, transport);
    else if (connection.kind === 'sentry') await sentry(connection, transport);
    else if (connection.kind === 'gitlab') await gitlab(connection, transport);
    else if (connection.kind === 'grafana') await grafana(connection, transport);
    else if (connection.kind === 'elasticsearch') await elasticsearch(connection, transport);
    else await jaeger(connection, transport);
    return done('ok');
  } catch (error) {
    if (error instanceof Stop) return done(error.result, error.subject);
    return done(resultOf(error));
  }
}
