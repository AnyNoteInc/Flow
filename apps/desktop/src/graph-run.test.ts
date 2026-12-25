import { expect, it } from 'vitest';
import { graphRuns } from './graph-run';

// S7-09: after a restart n8n goes on behind the browser step. When that step is the last one, nothing else asks the core
// to run a step, and the run must still end as completed.
const version = { revision: 1, digest: 'c'.repeat(64) };
const graph = { id: 'journal', name: 'Журнал', nodes: [
  { id: 'analyst', name: 'Аналитик', type: 'agent', parameters: {} },
  { id: 'site', name: 'Сайт', type: 'browser', parameters: {} },
] };
const run = { id: 'run', workflowId: 'journal', version } as never;
const step = (kind: string, nodeId: string | null, status = 'completed') => ({ kind, nodeId, status, summary: kind === 'agent' ? 'Отчёт' : null });
const runs = () => graphRuns({ version: () => ({ graph, ...version }) } as never, (() => {}) as never, () => undefined, () => {}, () => undefined,
  () => true, undefined, undefined, { recent: () => [], connection: () => undefined, comment: () => undefined, area: {} as never });

it('completes a process that ends with the browser step after a restart', () => {
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst'), step('browser', 'site')] as never)).toBe(true);
});
it('does not complete it while a step is missing or did not finish', () => {
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst')] as never)).toBe(false);
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst'), step('browser', 'site', 'failed')] as never)).toBe(false);
});
