import { z } from 'zod';
import {
  credentialLiteral, dashboardItem, dashboardPanel, logEntry, metricSeries, traceSpan, traceSummary,
  type DashboardItem, type DashboardPanel, type ElasticsearchConnection, type GrafanaConnection, type JaegerConnection, type LogEntry,
  observabilityToolInputs, type MetricSeries, type ObservabilityConnection, type ObservabilityFailure, type ObservabilityTool, type ObservabilityToolInput, type TraceSpan, type TraceSummary,
} from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure, call, type ApiRequest, type ApiTransport } from './company-api.js';

// Grafana, Elasticsearch and Jaeger of the company (S6-12, decisions.md#s6-12). Read only, twice
// over: the clients build every request themselves from fixed shapes, and `readOnly` lets through
// only the requests listed below, so no tool input can reach an endpoint that writes. Ranges,
// result counts, time and size are bounded by the connection's limits.
type Kind = 'grafana' | 'elasticsearch' | 'jaeger';
const indexPath = /^(?:[a-z0-9][a-z0-9._-]{0,99}(?:%2A)?)(?:%2C[a-z0-9][a-z0-9._-]{0,99}(?:%2A)?){0,19}\/_search$/;
const reads: Record<Kind, Array<[method: 'GET' | 'POST', path: RegExp, query: readonly string[]]>> = {
  grafana: [
    ['GET', /^api\/search$/, ['type', 'query', 'limit']],
    ['GET', /^api\/dashboards\/uid\/[A-Za-z0-9_-]{1,40}$/, []],
    ['GET', /^api\/datasources\/uid\/[A-Za-z0-9_-]{1,40}$/, []],
    ['GET', /^api\/frontend\/settings$/, []],
    ['POST', /^api\/ds\/query$/, []],
  ],
  elasticsearch: [['POST', indexPath, ['ignore_unavailable', 'allow_no_indices', 'timeout']]],
  jaeger: [
    ['GET', /^api\/traces$/, ['service', 'operation', 'start', 'end', 'limit', 'minDuration', 'tags']],
    ['GET', /^api\/traces\/(?:[0-9a-f]{16}|[0-9a-f]{32})$/, []],
  ],
};
/** Lets through only the reads of this kind of system; anything else fails before it is sent. */
export function readOnly(kind: Kind, transport: ApiTransport): ApiTransport {
  return request => {
    const method = request.method ?? 'GET';
    const allowed = reads[kind].some(([verb, path, query]) => verb === method && path.test(request.path) &&
      request.query.every(([key]) => query.includes(key)));
    if (!allowed || (method === 'GET' && request.body !== undefined)) return Promise.reject(new ApiFailure('permissions'));
    return transport(request);
  };
}

const hidden = 'Скрыто: похоже на секрет';
function clean(value: unknown, max: number) {
  const text = (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '')
    .replace(/[\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const cut = text.length > max ? [...text].slice(0, max - 1).join('') + '…' : text;
  return credentialLiteral(text) ? hidden : cut;
}
const optional = (value: unknown, max: number) => clean(value, max) || undefined;
/** A time range out of order or longer than the connection allows. */
export class RangeRefused extends Error { constructor() { super('Time range refused'); } }
function window(input: { from: string; to: string }, maxRangeHours: number) {
  const from = Date.parse(input.from), to = Date.parse(input.to);
  if (!(to > from) || to - from > maxRangeHours * 3_600_000) throw new RangeRefused();
  return { from, to };
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

// ---- Grafana: dashboards and Prometheus queries ---------------------------------------------------
const searchHit = z.looseObject({ uid: z.string(), title: z.string(), type: z.string().optional(), folderTitle: z.string().optional(), tags: z.array(z.string()).optional() });
const panelBody = z.looseObject({
  title: z.string().optional(), type: z.string().optional(),
  datasource: z.union([z.looseObject({ uid: z.string().optional() }), z.string(), z.null()]).optional(),
  targets: z.array(z.looseObject({ expr: z.string().optional(), query: z.string().optional() })).optional(),
  panels: z.array(z.unknown()).optional(),
});
const frameBody = z.looseObject({
  schema: z.looseObject({ fields: z.array(z.looseObject({ name: z.string().optional(), type: z.string().optional(),
    labels: z.record(z.string(), z.string()).nullish() })) }),
  data: z.looseObject({ values: z.array(z.array(z.union([z.number(), z.null()]))) }),
});

/**
 * What kind of data source this is. A token with the Viewer role may not read the data source
 * itself (403), but sees its type in the settings Grafana gives every signed-in user (S6-17.6).
 */
export async function sourceType(api: ApiTransport, uid: string): Promise<unknown> {
  try {
    const source = await call(api, { path: 'api/datasources/uid/' + uid, query: [] });
    return (source.body as { type?: unknown } | undefined)?.type;
  } catch (error) {
    if (!(error instanceof ApiFailure) || error.kind !== 'permissions') throw error;
    const settings = await call(api, { path: 'api/frontend/settings', query: [] });
    const known = z.looseObject({ datasources: z.record(z.string(), z.looseObject({ uid: z.string().optional(), type: z.string().optional() })) }).safeParse(settings.body);
    if (!known.success) throw error;
    return Object.values(known.data.datasources).find(item => item.uid === uid)?.type;
  }
}

export function grafanaApi(connection: Pick<GrafanaConnection, 'datasources' | 'limits'>, transport: ApiTransport) {
  const api = readOnly('grafana', transport);
  const { limits } = connection;
  async function dashboards(input: ObservabilityToolInput<'metrics_dashboards'>): Promise<{ items: DashboardItem[] } | { panels: DashboardPanel[] }> {
    if (input.uid) {
      const response = await call(api, { path: 'api/dashboards/uid/' + input.uid, query: [] });
      const body = z.looseObject({ dashboard: z.looseObject({ panels: z.array(z.unknown()).optional() }) }).safeParse(response.body);
      if (!body.success) throw new ApiFailure('incompatible');
      const flat = (list: unknown[]): z.infer<typeof panelBody>[] => list.flatMap(raw => {
        const panel = panelBody.safeParse(raw);
        if (!panel.success) return [];
        return [panel.data, ...flat(panel.data.panels ?? [])];
      });
      const panels = flat(body.data.dashboard.panels ?? []).filter(panel => panel.type !== 'row').slice(0, 50).map(panel => {
        const source = typeof panel.datasource === 'object' && panel.datasource ? panel.datasource.uid : undefined;
        return dashboardPanel.parse({
          title: clean(panel.title, 200), ...(source && /^[A-Za-z0-9_-]{1,40}$/.test(source) && { datasource: source }),
          queries: (panel.targets ?? []).slice(0, 8).map(target => clean(target.expr ?? target.query, 1000)).filter(Boolean),
        });
      });
      return { panels };
    }
    const query: ApiRequest['query'] = [['type', 'dash-db'], ['limit', String(Math.min(input.limit ?? 20, limits.maxResults))]];
    if (input.query) query.push(['query', input.query]);
    const response = await call(api, { path: 'api/search', query });
    const hits = z.array(searchHit).safeParse(response.body);
    if (!hits.success) throw new ApiFailure('incompatible');
    return { items: hits.data.filter(hit => /^[A-Za-z0-9_-]{1,40}$/.test(hit.uid)).slice(0, 50).map(hit => dashboardItem.parse({
      uid: hit.uid, title: clean(hit.title, 200), ...(hit.folderTitle && { folder: clean(hit.folderTitle, 200) }),
      tags: (hit.tags ?? []).slice(0, 10).map(tag => clean(tag, 50)),
    })) };
  }
  async function query(input: ObservabilityToolInput<'metrics_query'>): Promise<{ series: MetricSeries[]; truncated: boolean }> {
    if (!connection.datasources.includes(input.datasource)) throw new ApiFailure('permissions');
    const { from, to } = window(input, limits.maxRangeHours);
    // Only Prometheus: a query to an SQL data source could change data if Grafana's user may.
    if (await sourceType(api, input.datasource) !== 'prometheus') throw new ApiFailure('permissions');
    const points = Math.min(limits.maxResults, 1000);
    const step = Math.max(input.step ?? 60, Math.ceil((to - from) / 1000 / points));
    const response = await call(api, { path: 'api/ds/query', query: [], method: 'POST', body: {
      from: String(from), to: String(to),
      queries: [{ refId: 'A', datasource: { type: 'prometheus', uid: input.datasource }, expr: input.expr, range: true, instant: false,
        intervalMs: step * 1000, maxDataPoints: points }],
    } });
    const frames = z.looseObject({ results: z.looseObject({ A: z.looseObject({ frames: z.array(frameBody).optional(), error: z.string().optional() }) }) })
      .safeParse(response.body);
    if (!frames.success) throw new ApiFailure('incompatible');
    const result = frames.data.results.A;
    if (result.error) throw new ApiFailure('incompatible');
    const all = result.frames ?? [];
    const series = all.slice(0, 20).map(frame => {
      const times = frame.data.values[0] ?? [];
      const valueField = frame.schema.fields[1];
      const values = frame.data.values[1] ?? [];
      const pairs: Array<[number, number]> = times.flatMap((at, i) => typeof at === 'number' && typeof values[i] === 'number' ?
        [[at, values[i] as number] as [number, number]] : []).slice(-points);
      const labels = Object.fromEntries(Object.entries(valueField?.labels ?? {}).slice(0, 20).map(([key, value]) => [clean(key, 100), clean(value, 200)]));
      const top = pairs.reduce<[number, number] | undefined>((best, pair) => !best || pair[1] > best[1] ? pair : best, undefined);
      return metricSeries.parse({ labels, points: pairs, ...(top && { peak: { at: top[0], value: top[1] }, median: median(pairs.map(pair => pair[1])) }) });
    });
    return { series, truncated: all.length > series.length };
  }
  return { dashboards, query };
}

// ---- Elasticsearch: log search --------------------------------------------------------------------
const fields = ['@timestamp', 'message', 'log.level', 'level', 'service.name', 'trace.id', 'traceId', 'span.id', 'host.name',
  'error.type', 'error.message', 'http.response.status_code', 'url.path'];
const pick = (source: unknown, path: string): unknown => {
  if (typeof source !== 'object' || source === null) return undefined;
  const record = source as Record<string, unknown>;
  if (path in record) return record[path];
  const [head, ...rest] = path.split('.');
  return rest.length ? pick(record[head!], rest.join('.')) : undefined;
};
const hitBody = z.looseObject({ _index: z.string(), _source: z.unknown() });
/** Whether an index pattern the agent asked for lies inside one of the connection's patterns. */
export function insidePattern(asked: string, allowed: readonly string[]) {
  return allowed.some(pattern => pattern.endsWith('*') ? asked.startsWith(pattern.slice(0, -1)) : asked === pattern);
}
export function elasticsearchApi(connection: Pick<ElasticsearchConnection, 'indices' | 'limits'>, transport: ApiTransport) {
  const api = readOnly('elasticsearch', transport);
  const { limits } = connection;
  async function search(input: ObservabilityToolInput<'logs_search'>): Promise<{ total: number; items: LogEntry[]; truncated: boolean }> {
    if (input.index && !insidePattern(input.index, connection.indices)) throw new ApiFailure('permissions');
    const { from, to } = window(input, limits.maxRangeHours);
    const size = Math.min(input.limit ?? 50, limits.maxResults, 100);
    const indices = (input.index ? [input.index] : connection.indices).map(name => name.replaceAll('*', '%2A')).join('%2C');
    const response = await call(api, {
      path: indices + '/_search', method: 'POST',
      query: [['ignore_unavailable', 'true'], ['allow_no_indices', 'true'], ['timeout', limits.timeoutSeconds + 's']],
      body: {
        size, track_total_hits: 10_000, sort: [{ '@timestamp': { order: 'desc' } }], _source: fields,
        query: { bool: { filter: [
          { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString(), format: 'strict_date_optional_time' } } },
          { query_string: { query: input.query, default_operator: 'AND', allow_leading_wildcard: false, analyze_wildcard: false } },
        ] } },
      },
    });
    const body = z.looseObject({ hits: z.looseObject({ total: z.union([z.number(), z.looseObject({ value: z.number() })]).optional(),
      hits: z.array(hitBody) }) }).safeParse(response.body);
    if (!body.success) throw new ApiFailure('incompatible');
    const total = typeof body.data.hits.total === 'number' ? body.data.hits.total : body.data.hits.total?.value ?? body.data.hits.hits.length;
    const items = body.data.hits.hits.slice(0, size).flatMap(hit => {
      const source = hit._source;
      const at = Date.parse(String(pick(source, '@timestamp') ?? ''));
      if (!Number.isFinite(at)) return [];
      const trace = String(pick(source, 'trace.id') ?? pick(source, 'traceId') ?? '').toLowerCase();
      const span = String(pick(source, 'span.id') ?? '').toLowerCase();
      const status = Number(pick(source, 'http.response.status_code'));
      const errorType = optional(pick(source, 'error.type'), 200), errorMessage = optional(pick(source, 'error.message'), 1000);
      const path = optional(pick(source, 'url.path'), 300);
      const entry = logEntry.safeParse({
        at, index: clean(hit._index, 200), message: clean(pick(source, 'message'), 1000),
        level: optional(pick(source, 'log.level') ?? pick(source, 'level'), 20), service: optional(pick(source, 'service.name'), 100),
        ...(/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/.test(trace) && { traceId: trace }), ...(/^[0-9a-f]{16}$/.test(span) && { spanId: span }),
        host: optional(pick(source, 'host.name'), 200),
        ...((errorType || errorMessage) && { error: { ...(errorType && { type: errorType }), ...(errorMessage && { message: errorMessage }) } }),
        ...((Number.isInteger(status) || path) && { http: { ...(Number.isInteger(status) && { status }), ...(path && { path }) } }),
      });
      return entry.success ? [Object.fromEntries(Object.entries(entry.data).filter(([, value]) => value !== undefined)) as LogEntry] : [];
    });
    return { total, items, truncated: total > items.length };
  }
  return { search };
}

// ---- Jaeger: traces -------------------------------------------------------------------------------
const tag = z.looseObject({ key: z.string(), value: z.unknown() });
const span = z.looseObject({
  spanID: z.string(), operationName: z.string(), startTime: z.number(), duration: z.number(), processID: z.string(),
  references: z.array(z.looseObject({ refType: z.string(), spanID: z.string() })).nullish(),
  tags: z.array(tag).nullish(), logs: z.array(z.looseObject({ fields: z.array(tag).nullish() })).nullish(),
});
const trace = z.looseObject({ traceID: z.string(), spans: z.array(span), processes: z.record(z.string(), z.looseObject({ serviceName: z.string() })) });
const traceList = z.looseObject({ data: z.array(trace).nullish() });
const spanTags = ['error', 'otel.status_code', 'http.method', 'http.route', 'http.status_code', 'http.response.status_code', 'db.system',
  'peer.service', 'rpc.method', 'span.kind', 'exception.type'];
const failed = (item: z.infer<typeof span>) => (item.tags ?? []).some(entry =>
  (entry.key === 'error' && (entry.value === true || entry.value === 'true')) || (entry.key === 'otel.status_code' && entry.value === 'ERROR'));
function normalizeTraceId(value: string) {
  const id = value.toLowerCase().replace(/^0+(?=[0-9a-f]{16}$)/, '');
  return /^[0-9a-f]{1,32}$/.test(id) ? id.padStart(id.length > 16 ? 32 : 16, '0') : '';
}
export function jaegerApi(connection: Pick<JaegerConnection, 'services' | 'limits'>, transport: ApiTransport) {
  const api = readOnly('jaeger', transport);
  const { limits } = connection;
  const allowedService = (name: string) => !connection.services.length || connection.services.includes(name);
  async function search(input: ObservabilityToolInput<'traces_search'>): Promise<{ items: TraceSummary[] }> {
    if (!allowedService(input.service)) throw new ApiFailure('permissions');
    const { from, to } = window(input, limits.maxRangeHours);
    const query: ApiRequest['query'] = [['service', input.service], ['start', String(from * 1000)], ['end', String(to * 1000)],
      ['limit', String(Math.min(input.limit ?? 10, 20, limits.maxResults))]];
    if (input.operation) query.push(['operation', input.operation]);
    if (input.minDurationMs) query.push(['minDuration', input.minDurationMs + 'ms']);
    if (input.errorsOnly) query.push(['tags', '{"error":"true"}']);
    const response = await call(api, { path: 'api/traces', query });
    const list = traceList.safeParse(response.body);
    if (!list.success) throw new ApiFailure('incompatible');
    return { items: (list.data.data ?? []).slice(0, 20).flatMap(item => {
      const root = [...item.spans].sort((a, b) => a.startTime - b.startTime)[0];
      const id = normalizeTraceId(item.traceID);
      if (!root || !id) return [];
      const end = Math.max(...item.spans.map(entry => entry.startTime + entry.duration));
      return [traceSummary.parse({ traceId: id, service: clean(item.processes[root.processID]?.serviceName, 100),
        operation: clean(root.operationName, 200), startedAt: Math.floor(root.startTime / 1000), durationMs: (end - root.startTime) / 1000,
        spans: item.spans.length, errors: item.spans.filter(failed).length })];
    }) };
  }
  async function get(input: ObservabilityToolInput<'trace_get'>): Promise<{ traceId: string; services: string[]; spans: TraceSpan[]; truncated: boolean }> {
    const response = await call(api, { path: 'api/traces/' + input.traceId, query: [] });
    const list = traceList.safeParse(response.body);
    const found = list.success ? list.data.data?.find(item => normalizeTraceId(item.traceID) === normalizeTraceId(input.traceId)) : undefined;
    if (!list.success) throw new ApiFailure('incompatible');
    if (!found) throw new ApiFailure('address');
    const services = [...new Set(Object.values(found.processes).map(process => process.serviceName))];
    // A trace is shown when it passes through a service of the connection.
    if (!services.some(allowedService)) throw new ApiFailure('permissions');
    const ordered = [...found.spans].sort((a, b) => a.startTime - b.startTime);
    // Errors first when the trace is too long to show whole, then in order of time.
    const kept = new Set([...ordered.filter(failed), ...ordered].slice(0, 200));
    const spans = ordered.filter(item => kept.has(item)).flatMap(item => {
      const id = item.spanID.toLowerCase().padStart(16, '0');
      const parent = item.references?.find(ref => ref.refType === 'CHILD_OF')?.spanID.toLowerCase().padStart(16, '0');
      const parsed = traceSpan.safeParse({
        spanId: id, ...(parent && { parentId: parent }), service: clean(found.processes[item.processID]?.serviceName, 100),
        operation: clean(item.operationName, 200), startedAt: Math.floor(item.startTime / 1000), durationMs: item.duration / 1000,
        error: failed(item),
        tags: Object.fromEntries((item.tags ?? []).filter(entry => spanTags.includes(entry.key)).map(entry => [entry.key, clean(entry.value, 300)])),
        events: (item.logs ?? []).flatMap(log => {
          const fieldsOf = Object.fromEntries((log.fields ?? []).map(entry => [entry.key, entry.value]));
          const message = fieldsOf['exception.message'] ?? fieldsOf.message ?? fieldsOf.event;
          return message === undefined ? [] : [clean(message, 500)];
        }).slice(0, 5),
      });
      return parsed.success ? [parsed.data] : [];
    });
    return { traceId: normalizeTraceId(found.traceID), services: services.map(name => clean(name, 100)), spans, truncated: found.spans.length > spans.length };
  }
  return { search, get };
}

// ---- One call of a tool ---------------------------------------------------------------------------
const systems = { metrics_dashboards: 'grafana', metrics_query: 'grafana', logs_search: 'elasticsearch', traces_search: 'jaeger', trace_get: 'jaeger' } as const;
export type ObservabilityResult = { ok: true; data: Record<string, unknown> } | { ok: false; failure: ObservabilityFailure };
/** Reads for one tool. A failure comes back as a short reason the agent can act on: a wider range, another index, a connection to check. */
export async function readObservability(connection: ObservabilityConnection | undefined, transport: ApiTransport, tool: ObservabilityTool, raw: unknown): Promise<ObservabilityResult> {
  const read = (): Promise<Record<string, unknown>> => {
    const args = <T extends ObservabilityTool>(name: T) => observabilityToolInputs[name].parse(raw) as ObservabilityToolInput<T>;
    if (connection?.kind === 'grafana') return tool === 'metrics_query' ? grafanaApi(connection, transport).query(args('metrics_query')) :
      grafanaApi(connection, transport).dashboards(args('metrics_dashboards'));
    if (connection?.kind === 'elasticsearch') return elasticsearchApi(connection, transport).search(args('logs_search'));
    const jaeger = jaegerApi(connection as JaegerConnection, transport);
    return tool === 'trace_get' ? jaeger.get(args('trace_get')) : jaeger.search(args('traces_search'));
  };
  if (connection?.kind !== systems[tool]) return { ok: false, failure: { error: 'connection' } };
  try { return { ok: true, data: await read() }; } catch (error) {
    if (error instanceof RetryLater) return { ok: false, failure: { error: 'unavailable', retryAfterSeconds: Math.min(3600, Math.max(1, Math.ceil(error.seconds))) } };
    if (error instanceof RangeRefused) return { ok: false, failure: { error: 'range' } };
    return { ok: false, failure: { error: error instanceof ApiFailure && error.kind !== 'unconfirmed' ? error.kind : 'incompatible' } };
  }
}
