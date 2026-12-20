import {
  observabilityToolInputs, type ElasticsearchConnection, type GrafanaConnection, type JaegerConnection, type ObservabilityConnection,
} from '@flow/shared';
import { ApiFailure, elasticsearchApi, grafanaApi, jaegerApi, RangeRefused, RetryLater, type ApiTransport } from '@flow/integrations';
import type { ToolContext } from '@flow/mcp';
import { toolCatalog } from './tool-catalog';

// The MCP tools for the company's Grafana, Elasticsearch and Jaeger (S6-12). They run in the core
// behind the MCP gateway, which checks the role, the policy from «Настройки → Права» and writes the
// audit. Every request is a read built by the clients in @flow/integrations. A failure comes back
// as a short reason the agent can act on: a wider range, another index, a connection to check.
export interface ObservabilitySource {
  connections(): ObservabilityConnection[];
  /** HTTPS to the connection's origin with its token, timeout and size limit (companyHttp). */
  transport(connection: ObservabilityConnection): ApiTransport;
}
type Kind = ObservabilityConnection['kind'];
type Of<K extends Kind> = Extract<ObservabilityConnection, { kind: K }>;

export function observabilityTools(source: ObservabilitySource) {
  const { tools, add } = toolCatalog(observabilityToolInputs);
  async function use<K extends Kind>(ctx: ToolContext, name: string, kind: K, read: (connection: Of<K>, transport: ApiTransport) => Promise<object>) {
    ctx.check();
    const connection = source.connections().find((item): item is Of<K> => item.name === name && item.kind === kind);
    if (!connection) return { error: 'connection' };
    try {
      const result = await read(connection, source.transport(connection));
      ctx.check();
      return { connection: name, ...result };
    } catch (error) {
      if (error instanceof RetryLater) return { error: 'unavailable', retryAfterSeconds: error.seconds };
      if (error instanceof RangeRefused) return { error: 'range' };
      if (error instanceof ApiFailure) return { error: error.kind };
      throw error;
    }
  }
  add('metrics_dashboards', 'Дашборды Grafana компании или панели одного дашборда с их запросами', (args, ctx) =>
    use(ctx, args.connection, 'grafana', (connection: GrafanaConnection, transport) => grafanaApi(connection, transport).dashboards(args)));
  add('metrics_query', 'Запрос PromQL к источнику Prometheus в Grafana за интервал: ряды, пик и медиана', (args, ctx) =>
    use(ctx, args.connection, 'grafana', (connection: GrafanaConnection, transport) => grafanaApi(connection, transport).query(args)));
  add('logs_search', 'Поиск по логам в Elasticsearch за интервал, запрос в синтаксисе Lucene, новые сверху', (args, ctx) =>
    use(ctx, args.connection, 'elasticsearch', (connection: ElasticsearchConnection, transport) => elasticsearchApi(connection, transport).search(args)));
  add('traces_search', 'Поиск трасс Jaeger по сервису за интервал, можно только с ошибками', (args, ctx) =>
    use(ctx, args.connection, 'jaeger', (connection: JaegerConnection, transport) => jaegerApi(connection, transport).search(args)));
  add('trace_get', 'Трасса Jaeger по id: спаны, ошибки и их события', (args, ctx) =>
    use(ctx, args.connection, 'jaeger', (connection: JaegerConnection, transport) => jaegerApi(connection, transport).get(args)));
  return tools;
}
