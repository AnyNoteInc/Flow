import { z } from 'zod';
import { datasourceUid, indexPattern, jaegerService } from './services.ts';
import { referenceName } from './workflows.ts';

// Grafana, Elasticsearch and Jaeger of the company for agents (S6-12, question 7). Five internal
// tools of the MCP gateway, all of them reads: the clients build every request themselves, and
// the agent only fills in a query, a time range and names from the connection.
export const observabilityTool = z.enum(['metrics_dashboards', 'metrics_query', 'logs_search', 'traces_search', 'trace_get']);
export type ObservabilityTool = z.infer<typeof observabilityTool>;

const when = z.iso.datetime({ offset: true });
const range = { from: when, to: when };
const plain = (max: number) => z.string().min(1).max(max).refine(value => !/[\p{Cc}]/u.test(value), 'No control characters');
export const traceId = z.string().regex(/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/);
export const observabilityToolInputs = {
  metrics_dashboards: z.strictObject({
    connection: referenceName, query: plain(100).optional(), uid: datasourceUid.optional(), limit: z.int().min(1).max(50).optional(),
  }),
  metrics_query: z.strictObject({
    connection: referenceName, datasource: datasourceUid, expr: plain(1000), ...range, step: z.int().min(15).max(3600).optional(),
  }),
  logs_search: z.strictObject({
    connection: referenceName, index: indexPattern.optional(), query: plain(500), ...range, limit: z.int().min(1).max(100).optional(),
  }),
  traces_search: z.strictObject({
    connection: referenceName, service: jaegerService, operation: plain(200).optional(), ...range,
    minDurationMs: z.int().min(1).max(3_600_000).optional(), errorsOnly: z.boolean().optional(), limit: z.int().min(1).max(20).optional(),
  }),
  trace_get: z.strictObject({ connection: referenceName, traceId }),
};
export type ObservabilityToolInput<T extends ObservabilityTool> = z.infer<(typeof observabilityToolInputs)[T]>;

// What the agent gets back: projections with bounded sizes. Log lines keep a fixed set of fields;
// text that looks like a secret is replaced before it leaves the connectors code.
const text = (max: number) => z.string().max(max);
const stamp = z.int().min(0);
export const dashboardItem = z.strictObject({ uid: datasourceUid, title: text(200), folder: text(200).optional(), tags: z.array(text(50)).max(10) });
export const dashboardPanel = z.strictObject({ title: text(200), datasource: datasourceUid.optional(), queries: z.array(text(1000)).max(8) });
export const metricSeries = z.strictObject({
  labels: z.record(text(100), text(200)),
  points: z.array(z.tuple([stamp, z.number()])).max(1000),
  /** The highest point and the median, so a spike reads at a glance. */
  peak: z.strictObject({ at: stamp, value: z.number() }).optional(), median: z.number().optional(),
});
export const logEntry = z.strictObject({
  at: stamp, index: text(200), message: text(1000), level: text(20).optional(), service: text(100).optional(),
  traceId: traceId.optional(), spanId: z.string().regex(/^[0-9a-f]{16}$/).optional(), host: text(200).optional(),
  error: z.strictObject({ type: text(200).optional(), message: text(1000).optional() }).optional(),
  http: z.strictObject({ status: z.int().optional(), path: text(300).optional() }).optional(),
});
export const traceSummary = z.strictObject({
  traceId, service: text(100), operation: text(200), startedAt: stamp, durationMs: z.number().min(0), spans: z.int().min(0), errors: z.int().min(0),
});
export const traceSpan = z.strictObject({
  spanId: z.string().regex(/^[0-9a-f]{16}$/), parentId: z.string().regex(/^[0-9a-f]{16}$/).optional(), service: text(100), operation: text(200),
  startedAt: stamp, durationMs: z.number().min(0), error: z.boolean(), tags: z.record(text(60), text(300)), events: z.array(text(500)).max(5),
});
export type DashboardItem = z.infer<typeof dashboardItem>;
export type DashboardPanel = z.infer<typeof dashboardPanel>;
export type MetricSeries = z.infer<typeof metricSeries>;
export type LogEntry = z.infer<typeof logEntry>;
export type TraceSummary = z.infer<typeof traceSummary>;
export type TraceSpan = z.infer<typeof traceSpan>;
