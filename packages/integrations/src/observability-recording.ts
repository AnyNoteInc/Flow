import type { ApiRequest, ApiResponse, ApiTransport } from './company-api.js';
import esSearch from './fixtures/company/observability/es-search.json' with { type: 'json' };
import grafanaDashboard from './fixtures/company/observability/grafana-dashboard.json' with { type: 'json' };
import grafanaDatasource from './fixtures/company/observability/grafana-datasource.json' with { type: 'json' };
import grafanaSql from './fixtures/company/observability/grafana-datasource-sql.json' with { type: 'json' };
import grafanaQuery from './fixtures/company/observability/grafana-query.json' with { type: 'json' };
import grafanaSearch from './fixtures/company/observability/grafana-search.json' with { type: 'json' };
import jaegerTrace from './fixtures/company/observability/jaeger-trace.json' with { type: 'json' };
import jaegerTraces from './fixtures/company/observability/jaeger-traces.json' with { type: 'json' };

const json = (body: unknown): ApiResponse => ({ status: 200, headers: { 'content-type': 'application/json' }, body: structuredClone(body) });
// Recorded answers of a company's Grafana, Elasticsearch and Jaeger around one incident: payment
// timeouts on 18 December 2026 at 07:01 UTC. Written in the systems' formats, not captured from them.
export function recordedObservability() {
  const sent: ApiRequest[] = [];
  const transport: ApiTransport = async request => {
    sent.push(structuredClone(request));
    const key = (request.method ?? 'GET') + ' ' + request.path;
    if (key === 'GET api/search') return json(grafanaSearch);
    if (key === 'GET api/dashboards/uid/checkout') return json(grafanaDashboard);
    if (key === 'GET api/datasources/uid/prom-main') return json(grafanaDatasource);
    if (key === 'GET api/datasources/uid/pg-billing') return json(grafanaSql);
    if (key === 'POST api/ds/query') return json(grafanaQuery);
    if (key.startsWith('POST ') && key.endsWith('/_search')) return json(esSearch);
    if (key === 'GET api/traces') return json(jaegerTraces);
    if (key === 'GET api/traces/4bf92f3577b34da6a3ce929d0e0e4736') return json(jaegerTrace);
    return { status: 404, headers: {}, body: { message: 'Not found' } };
  };
  return { transport, sent };
}
