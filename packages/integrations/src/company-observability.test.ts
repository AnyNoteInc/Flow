import { describe, expect, it } from 'vitest';
import { defaultObservabilityLimits } from '@flow/shared';
import type { ApiFailure, ApiRequest } from './company-api.js';
import { elasticsearchApi, grafanaApi, insidePattern, jaegerApi, RangeRefused, readOnly } from './company-observability.js';
import { recordedObservability } from './observability-recording.js';

const limits = defaultObservabilityLimits;
const range = { from: '2026-12-18T06:50:00Z', to: '2026-12-18T07:10:00Z' };

describe('read only', () => {
  it('lets through only the listed reads of each system', async () => {
    const { transport, sent } = recordedObservability();
    const refused = async (kind: 'grafana' | 'elasticsearch' | 'jaeger', request: ApiRequest) =>
      readOnly(kind, transport)(request).then(() => 'sent', (error: ApiFailure) => error.kind);
    for (const [kind, request] of [
      ['grafana', { path: 'api/dashboards/db', query: [], method: 'POST', body: {} }],
      ['grafana', { path: 'api/datasources/proxy/uid/pg-billing/api/v1/admin/tsdb/delete_series', query: [], method: 'POST' }],
      ['grafana', { path: 'api/annotations', query: [], method: 'POST', body: {} }],
      ['grafana', { path: 'api/search', query: [['type', 'dash-db']], method: 'PUT', body: {} }],
      ['grafana', { path: 'api/search', query: [['permission', 'Edit']] }],
      ['elasticsearch', { path: 'logs-checkout%2A/_delete_by_query', query: [], method: 'POST', body: {} }],
      ['elasticsearch', { path: '_bulk', query: [], method: 'POST', body: {} }],
      ['elasticsearch', { path: 'logs-checkout%2A/_search', query: [['scroll', '1m']], method: 'POST', body: {} }],
      ['elasticsearch', { path: 'logs-checkout%2A/_search', query: [], method: 'PUT', body: {} }],
      ['elasticsearch', { path: '_search', query: [], method: 'POST', body: {} }],
      ['jaeger', { path: 'api/traces', query: [], method: 'POST', body: {} }],
      ['jaeger', { path: 'api/archive/4bf92f3577b34da6', query: [], method: 'POST' }],
    ] as const) expect(await refused(kind, request as unknown as ApiRequest), `${kind} ${request.path}`).toBe('permissions');
    expect(sent).toHaveLength(0);
    expect(await refused('elasticsearch', { path: 'logs-checkout%2A%2Clogs-payments%2A/_search', query: [['ignore_unavailable', 'true']], method: 'POST', body: {} })).toBe('sent');
  });

  it('keeps index patterns inside the connection', () => {
    expect(insidePattern('logs-checkout-2026.12*', ['logs-checkout*'])).toBe(true);
    expect(insidePattern('logs-billing*', ['logs-checkout*', 'logs-payments'])).toBe(false);
    expect(insidePattern('logs-payments', ['logs-checkout*', 'logs-payments'])).toBe(true);
  });
});

describe('Grafana', () => {
  const grafana = { datasources: ['prom-main', 'pg-billing'], limits };
  it('lists dashboards and the queries of their panels', async () => {
    const { transport, sent } = recordedObservability();
    const api = grafanaApi(grafana, transport);
    expect(await api.dashboards({ connection: 'grafana', query: 'checkout' })).toEqual({ items: [
      { uid: 'checkout', title: 'Checkout', folder: 'Payments', tags: ['payments', 'sla'] },
      { uid: 'infra-nodes', title: 'Узлы кластера', folder: 'Инфраструктура', tags: [] },
    ] });
    expect(sent[0]!.query).toEqual([['type', 'dash-db'], ['limit', '20'], ['query', 'checkout']]);
    const { panels } = await api.dashboards({ connection: 'grafana', uid: 'checkout' }) as { panels: unknown[] };
    expect(panels).toEqual([
      { title: 'Ответы 5xx по сервисам', datasource: 'prom-main', queries: ['sum by (service) (rate(http_server_requests_total{status=~"5.."}[5m]))'] },
      { title: 'Время ответа p95', datasource: 'prom-main', queries: ['histogram_quantile(0.95, sum by (le, service) (rate(http_server_duration_seconds_bucket[5m])))'] },
      { title: 'Платежи за сутки', datasource: 'pg-billing', queries: [] },
    ]);
  });

  it('queries Prometheus only, inside the range limit, and shows the spike', async () => {
    const { transport, sent } = recordedObservability();
    const api = grafanaApi(grafana, transport);
    const expr = 'sum by (service) (rate(http_server_requests_total{status=~"5.."}[5m]))';
    const { series } = await api.query({ connection: 'grafana', datasource: 'prom-main', expr, ...range });
    expect(series[0]).toMatchObject({ labels: { service: 'checkout' }, peak: { at: Date.parse('2026-12-18T07:01:00Z'), value: 14.5 } });
    expect(series[0]!.median).toBeLessThan(0.5);
    expect(series[1]).toMatchObject({ labels: { service: 'catalog' }, peak: { value: 0.1 } });
    expect(sent.at(-1)).toMatchObject({ method: 'POST', path: 'api/ds/query', body: { from: String(Date.parse(range.from)),
      queries: [{ datasource: { type: 'prometheus', uid: 'prom-main' }, expr, range: true }] } });
    await expect(api.query({ connection: 'grafana', datasource: 'pg-billing', expr: 'delete from payments', ...range }))
      .rejects.toMatchObject({ kind: 'permissions' });
    await expect(api.query({ connection: 'grafana', datasource: 'other', expr, ...range })).rejects.toMatchObject({ kind: 'permissions' });
    await expect(api.query({ connection: 'grafana', datasource: 'prom-main', expr, from: range.from, to: '2026-12-20T07:00:00Z' }))
      .rejects.toBeInstanceOf(RangeRefused);
    expect(sent.filter(request => request.path === 'api/ds/query')).toHaveLength(1);
  });
});

describe('Elasticsearch', () => {
  const elastic = { indices: ['logs-checkout*', 'logs-payments*'], limits };
  it('builds the search itself and keeps a fixed set of fields', async () => {
    const { transport, sent } = recordedObservability();
    const result = await elasticsearchApi(elastic, transport).search({ connection: 'logs', query: 'PaymentTimeoutException OR "timed out"', ...range, limit: 20 });
    expect(sent[0]).toMatchObject({ method: 'POST', path: 'logs-checkout%2A%2Clogs-payments%2A/_search',
      query: [['ignore_unavailable', 'true'], ['allow_no_indices', 'true'], ['timeout', '20s']] });
    const body = sent[0]!.body as { size: number; query: { bool: { filter: Array<Record<string, unknown>> } }; _source: string[] };
    expect(body.size).toBe(20);
    expect(body.query.bool.filter[1]).toEqual({ query_string: { query: 'PaymentTimeoutException OR "timed out"', default_operator: 'AND',
      allow_leading_wildcard: false, analyze_wildcard: false } });
    expect(body._source).not.toContain('user.email');
    expect(result.total).toBe(3);
    expect(result.items[0]).toEqual({
      at: Date.parse('2026-12-18T07:01:12.481Z'), index: '.ds-logs-checkout-2026.12.18-000001',
      message: 'Payment authorization timed out after 10000 ms, order 8841', level: 'ERROR', service: 'checkout',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', host: 'checkout-7d9f-x2',
      error: { type: 'PaymentTimeoutException', message: 'POST https://payments-gateway.internal/charge timed out' },
      http: { status: 504, path: '/api/checkout' },
    });
    expect(result.items[2]!.message).toBe('Скрыто: похоже на секрет');
    expect(JSON.stringify(result)).not.toMatch(/buyer@example|stack_trace|glpat-/);
  });

  it('refuses an index outside the connection and too long a range', async () => {
    const { transport, sent } = recordedObservability();
    const api = elasticsearchApi(elastic, transport);
    await expect(api.search({ connection: 'logs', index: 'audit*', query: 'x', ...range })).rejects.toMatchObject({ kind: 'permissions' });
    await expect(api.search({ connection: 'logs', query: 'x', from: range.to, to: range.from })).rejects.toBeInstanceOf(RangeRefused);
    expect(sent).toHaveLength(0);
  });
});

describe('Jaeger', () => {
  const jaeger = { services: ['checkout', 'payments-gateway'], limits };
  it('finds traces with errors and reads one with its error events', async () => {
    const { transport, sent } = recordedObservability();
    const api = jaegerApi(jaeger, transport);
    const { items } = await api.search({ connection: 'traces', service: 'checkout', ...range, errorsOnly: true, limit: 5 });
    expect(sent[0]!.query).toEqual([['service', 'checkout'], ['start', String(Date.parse(range.from) * 1000)],
      ['end', String(Date.parse(range.to) * 1000)], ['limit', '5'], ['tags', '{"error":"true"}']]);
    expect(items[0]).toEqual({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', service: 'checkout', operation: 'POST /api/checkout',
      startedAt: Date.parse('2026-12-18T07:01:02.470Z'), durationMs: 10020, spans: 3, errors: 2 });
    expect(items[1]).toMatchObject({ traceId: '1f2e3d4c5b6a7980', errors: 0 });
    const trace = await api.get({ connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(trace.services).toEqual(['checkout', 'payments-gateway']);
    expect(trace.spans.filter(span => span.error).map(span => [span.service, span.operation, span.events])).toEqual([
      ['checkout', 'POST /api/checkout', ['PaymentTimeoutException: charge timed out']],
      ['payments-gateway', 'POST /charge', ['upstream bank timeout']],
    ]);
    expect(trace.spans.find(span => span.operation === 'SELECT orders')).toMatchObject({ parentId: '00f067aa0ba902b7', tags: { 'db.system': 'postgresql' } });
    expect(JSON.stringify(trace)).not.toMatch(/db\.statement|authorization|Bearer/);
  });

  it('keeps to the services of the connection', async () => {
    const { transport, sent } = recordedObservability();
    await expect(jaegerApi(jaeger, transport).search({ connection: 'traces', service: 'billing', ...range })).rejects.toMatchObject({ kind: 'permissions' });
    expect(sent).toHaveLength(0);
    await expect(jaegerApi({ services: ['billing'], limits }, transport).get({ connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' }))
      .rejects.toMatchObject({ kind: 'permissions' });
  });
});
