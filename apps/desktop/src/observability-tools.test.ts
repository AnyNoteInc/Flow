import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readObservability, recordedObservability } from '@flow/integrations';
import { defaultPolicy, toolAuthority, type ToolAudit } from '@flow/mcp';
import { credentialLiteral, defaultObservabilityLimits, observabilityTool, type InternalTool, type ObservabilityConnection,
  type ToolPolicy, type ToolSubject } from '@flow/shared';
import { observabilityTools } from './observability-tools';

const limits = defaultObservabilityLimits;
const connections: ObservabilityConnection[] = [
  { kind: 'grafana', name: 'grafana', origin: 'https://grafana.corp.example/', token: '${secret:grafana}', datasources: ['prom-main'], limits },
  { kind: 'elasticsearch', name: 'logs', origin: 'https://logs.corp.example/', indices: ['logs-checkout*', 'logs-payments*'], limits,
    auth: { scheme: 'apiKey', key: '${secret:logs}' } },
  { kind: 'jaeger', name: 'traces', origin: 'https://jaeger.corp.example/', services: [], limits },
];
const session = randomUUID();
const step = (role: ToolSubject['role'] = 'developer'): ToolSubject =>
  ({ session, threadId: randomUUID(), role, account: 'e'.repeat(64), runId: randomUUID(), workflowId: 'payment-incident' });

function gateway(subject: ToolSubject, policies = new Map<InternalTool, ToolPolicy>()) {
  const recorded = recordedObservability();
  const audit: ToolAudit[] = [];
  const authority = toolAuthority({
    operations: () => observabilityTools({ connections: () => connections, read: (connection, tool, input) => readObservability(connection, recorded.transport, tool, input) }),
    policy: (_, name) => policies.get(name) ?? defaultPolicy(name), current: () => true,
    audit: item => audit.push(item), sensitive: credentialLiteral,
  });
  const { lease } = authority.issue({ port: 3030, token: 'a'.repeat(64) }, subject);
  async function call(name?: string, args: Record<string, unknown> = {}) {
    const answer = await authority.respond({ ticket: randomUUID(), grantToken: lease.grantToken, session, threadId: subject.threadId,
      ...(name && { call: { name, arguments: args } }) });
    return answer;
  }
  return { call, audit, sent: recorded.sent };
}
const data = (answer: Awaited<ReturnType<ReturnType<typeof gateway>['call']>>) => {
  if (answer.type !== 'output') throw new Error('Refused: ' + answer.type);
  return answer.data;
};

describe('observability through the MCP gateway (S6-12)', () => {
  it('lets an agent go from an error to its logs, its trace and the spike of the metric', async () => {
    const { call, sent, audit } = gateway(step());
    const listed = await call();
    expect(listed.type === 'list' && listed.tools.map(tool => tool.name)).toEqual(observabilityTool.options);

    // The Sentry error says PaymentTimeoutException at 07:01; the agent looks around that minute.
    const window = { from: '2026-12-18T06:50:00Z', to: '2026-12-18T07:10:00Z' };
    const logs = data(await call('logs_search', { connection: 'logs', query: 'PaymentTimeoutException', ...window }));
    const [first] = logs.items as Array<{ traceId?: string; service?: string }>;
    expect(first).toMatchObject({ service: 'checkout', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });

    const trace = data(await call('trace_get', { connection: 'traces', traceId: first!.traceId }));
    const failing = (trace.spans as Array<{ error: boolean; service: string; operation: string; events: string[] }>).filter(span => span.error);
    expect(failing.map(span => span.service + ' ' + span.operation)).toEqual(['checkout POST /api/checkout', 'payments-gateway POST /charge']);
    expect(failing[1]!.events).toEqual(['upstream bank timeout']);

    const panels = data(await call('metrics_dashboards', { connection: 'grafana', uid: 'checkout' }));
    const errors = (panels.panels as Array<{ title: string; datasource: string; queries: string[] }>)[0]!;
    const metric = data(await call('metrics_query', { connection: 'grafana', datasource: errors.datasource, expr: errors.queries[0], ...window }));
    const checkout = (metric.series as Array<{ labels: Record<string, string>; peak: { at: number; value: number }; median: number }>)
      .find(series => series.labels.service === 'checkout')!;
    expect(checkout.peak).toEqual({ at: Date.parse('2026-12-18T07:01:00Z'), value: 14.5 });
    expect(checkout.peak.value / checkout.median).toBeGreaterThan(20);

    // Every request that reached the company's systems was a read.
    expect(sent.map(request => (request.method ?? 'GET') + ' ' + request.path)).toEqual([
      'POST logs-checkout%2A%2Clogs-payments%2A/_search', 'GET api/traces/4bf92f3577b34da6a3ce929d0e0e4736',
      'GET api/dashboards/uid/checkout', 'GET api/datasources/uid/prom-main', 'POST api/ds/query',
    ]);
    expect(audit.filter(item => item.status === 'completed').map(item => item.name))
      .toEqual(['logs_search', 'trace_get', 'metrics_dashboards', 'metrics_query']);
  });

  it('answers with a reason the agent can act on, and refuses what is outside the connection', async () => {
    const { call, sent } = gateway(step());
    expect(data(await call('logs_search', { connection: 'logs', index: 'audit*', query: 'x', from: '2026-12-18T06:00:00Z', to: '2026-12-18T07:00:00Z' })))
      .toEqual({ error: 'permissions', available: [{ name: 'logs', indices: ['logs-checkout*', 'logs-payments*'] }] });
    expect(data(await call('logs_search', { connection: 'logs', query: 'x', from: '2026-12-10T00:00:00Z', to: '2026-12-18T07:00:00Z' })))
      .toEqual({ error: 'range' });
    expect(data(await call('metrics_query', { connection: 'logs', datasource: 'prom-main', expr: 'up', from: '2026-12-18T06:00:00Z', to: '2026-12-18T07:00:00Z' })))
      .toEqual({ error: 'connection', available: [{ name: 'grafana', datasources: ['prom-main'] }] });
    // Arguments outside the schema never reach a client.
    expect((await call('logs_search', { connection: 'logs', query: 'x', from: '2026-12-18T06:00:00Z', to: '2026-12-18T07:00:00Z', body: { script: 'ctx._source' } })).type).toBe('refused');
    expect((await call('logs_delete', { connection: 'logs' })).type).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  it('follows the role and the policy from the settings', async () => {
    const watcher = gateway({ ...step('chat'), runId: undefined, workflowId: undefined, area: 'watch' });
    const listed = await watcher.call();
    expect(listed.type === 'list' && listed.tools.length).toBe(0);
    expect((await watcher.call('trace_get', { connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' })).type).toBe('refused');
    // The assistant that builds a process reads too (S8-13).
    for (const role of ['chat', 'assistant'] as const) {
      const { call } = gateway({ ...step(role), runId: undefined, ...(role === 'chat' && { workflowId: undefined }) });
      expect(data(await call('trace_get', { connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' })).traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    }
    const denied = gateway(step(), new Map([['logs_search', 'deny']]));
    expect((await denied.call('logs_search', { connection: 'logs', query: 'x', from: '2026-12-18T06:00:00Z', to: '2026-12-18T07:00:00Z' })).type).toBe('refused');
    expect(denied.sent).toHaveLength(0);
  });
});
