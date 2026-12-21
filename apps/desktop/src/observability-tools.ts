import { observabilityToolInputs, observabilityToolOutputs, type ObservabilityConnection, type ObservabilityTool } from '@flow/shared';
import type { ObservabilityResult } from '@flow/integrations';
import type { ToolContext } from '@flow/mcp';
import { toolCatalog } from './tool-catalog';

// The MCP tools for the company's Grafana, Elasticsearch and Jaeger (S6-12). They run in the core
// behind the MCP gateway, which checks the role, the policy from «Настройки → Права» and writes the
// audit. Every request is a read built by the clients in @flow/integrations. A failure comes back
// as a short reason the agent can act on: a wider range, another index, a connection to check.
export interface ObservabilitySource {
  connections(): ObservabilityConnection[];
  /** One read, in the process that may reach the connection's address (company-queries.ts). */
  read(connection: ObservabilityConnection, tool: ObservabilityTool, input: object, signal: AbortSignal): Promise<ObservabilityResult>;
}
/** What the agent may name in this connection: it asks with an unknown name when it does not know one. */
function described(connection: ObservabilityConnection) {
  const { name } = connection;
  switch (connection.kind) {
    case 'grafana': return { name, datasources: connection.datasources };
    case 'elasticsearch': return { name, indices: connection.indices };
    case 'jaeger': return { name, services: connection.services.length ? connection.services : 'любые' };
  }
}

export function observabilityTools(source: ObservabilitySource) {
  const { tools, add } = toolCatalog(observabilityToolInputs);
  async function use(ctx: ToolContext, kind: ObservabilityConnection['kind'], tool: ObservabilityTool, args: { connection: string }) {
    ctx.check();
    const known = source.connections().filter(item => item.kind === kind);
    const connection = known.find(item => item.name === args.connection);
    if (!connection) return { error: 'connection', available: known.map(described) };
    const result = await source.read(connection, tool, args, ctx.signal);
    ctx.check();
    if (!result.ok) return { ...result.failure, ...(result.failure.error === 'permissions' && { available: [described(connection)] }) };
    return { connection: connection.name, ...observabilityToolOutputs[tool].parse(result.data) };
  }
  add('metrics_dashboards', 'Дашборды Grafana компании или панели одного дашборда с их запросами', (args, ctx) => use(ctx, 'grafana', 'metrics_dashboards', args));
  add('metrics_query', 'Запрос PromQL к источнику Prometheus в Grafana за интервал: ряды, пик и медиана', (args, ctx) => use(ctx, 'grafana', 'metrics_query', args));
  add('logs_search', 'Поиск по логам в Elasticsearch за интервал, запрос в синтаксисе Lucene, новые сверху', (args, ctx) => use(ctx, 'elasticsearch', 'logs_search', args));
  add('traces_search', 'Поиск трасс Jaeger по сервису за интервал, можно только с ошибками', (args, ctx) => use(ctx, 'jaeger', 'traces_search', args));
  add('trace_get', 'Трасса Jaeger по id: спаны, ошибки и их события', (args, ctx) => use(ctx, 'jaeger', 'trace_get', args));
  return tools;
}
