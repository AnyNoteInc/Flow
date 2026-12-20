import { describe, expect, it } from 'vitest';
import { internalTool, observabilityTool, observabilityToolInputs } from '../src/index.js';

describe('observability tools (S6-12)', () => {
  it('are internal tools of the gateway', () => {
    for (const name of observabilityTool.options) expect(internalTool.safeParse(name).success, name).toBe(true);
    expect(Object.keys(observabilityToolInputs).sort()).toEqual([...observabilityTool.options].sort());
  });
  it('take only bounded reads', () => {
    const window = { connection: 'logs', from: '2026-12-18T06:50:00Z', to: '2026-12-18T07:10:00Z' };
    expect(observabilityToolInputs.logs_search.safeParse({ ...window, query: 'PaymentTimeoutException' }).success).toBe(true);
    expect(observabilityToolInputs.logs_search.safeParse({ ...window, query: 'x', limit: 101 }).success).toBe(false);
    expect(observabilityToolInputs.logs_search.safeParse({ ...window, query: 'x', index: '*' }).success).toBe(false);
    expect(observabilityToolInputs.logs_search.safeParse({ ...window, query: 'x', body: {} }).success).toBe(false);
    expect(observabilityToolInputs.logs_search.safeParse({ ...window, query: 'x\u0000' }).success).toBe(false);
    expect(observabilityToolInputs.metrics_query.safeParse({ ...window, connection: 'grafana', datasource: 'prom-main', expr: 'up', step: 5 }).success).toBe(false);
    expect(observabilityToolInputs.traces_search.safeParse({ ...window, connection: 'traces', service: 'checkout', limit: 21 }).success).toBe(false);
    expect(observabilityToolInputs.trace_get.safeParse({ connection: 'traces', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' }).success).toBe(true);
    expect(observabilityToolInputs.trace_get.safeParse({ connection: 'traces', traceId: '4BF92F' }).success).toBe(false);
    expect(observabilityToolInputs.metrics_query.safeParse({ ...window, from: 'yesterday', connection: 'grafana', datasource: 'prom-main', expr: 'up' }).success).toBe(false);
  });
});
