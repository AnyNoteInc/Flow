import { expect, it, vi } from 'vitest';
import { copyGraph, dailyMailGraph, graphOperation, templateGraph, type GraphAgentAnswer, type GraphAgentTask, type GraphNode } from '@flow/shared';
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
  () => true, undefined, undefined, { recent: () => [], connection: () => undefined, comment: () => undefined, found: () => undefined, area: {} as never, note: () => '' });

it('completes a process that ends with the browser step after a restart', () => {
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst'), step('browser', 'site')] as never)).toBe(true);
});
it('does not complete it while a step is missing or did not finish', () => {
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst')] as never)).toBe(false);
  expect(runs().validateCompletion(run, [step('dispatch', null), step('agent', 'analyst'), step('browser', 'site', 'failed')] as never)).toBe(false);
});

const signal = new AbortController().signal;
const context = (nodes: GraphNode[], at: number, previous: unknown[]) => ({
  run: { id: 'run', workflowId: 'journal', version, event: { source: 'manual', key: '1', project: 'personal', title: 'Запуск', time: '2026-12-26T09:00:00.000Z' } },
  request: { kind: graphOperation(nodes[at]!), nodeId: nodes[at]!.id }, previous, signal }) as never;
const answering = (report: string) => vi.fn<(task: GraphAgentTask, ...rest: unknown[]) => Promise<GraphAgentAnswer>>(async task => ({ report, model: task.model, threadId: task.threadId }));
const done = (kind: string, id: string, node: string | null) => ({ kind, id, nodeId: node, runId: 'run', status: 'completed', summary: 'начало', model: null });

it('gives the whole report of the browser step to the agent after it, and tells the core that the answer rests on a site (S8-11)', async () => {
  const graph = templateGraph('review', 'review');
  const site = { id: 'site', name: 'Сайт', type: 'browser', position: [0, 0], parameters: { url: 'https://example.invalid/', task: 'Прочитай.' } } as GraphNode;
  const nodes = [graph.nodes[0]!, site, graph.nodes[1]!, graph.nodes.at(-1)!];
  const agent = answering('Вывод.');
  const full = vi.fn((_: string, id: string) => id === 'b' ? 'Полный отчёт с сайта. '.repeat(40) : undefined);
  const plans = graphRuns({ version: () => ({ graph: { ...graph, nodes }, revision: 1, digest: 'c'.repeat(64) }) } as never, agent, () => undefined, () => {},
    () => undefined, () => true, undefined, undefined, { recent: () => [], connection: () => undefined, comment: () => undefined, found: () => undefined, area: {} as never, note: () => '' }, undefined, full);
  const first = [done('dispatch', 'd', null)];
  await plans.execute(context(nodes, 0, first));
  expect(agent.mock.calls[0]![2]).not.toHaveProperty('external');
  const after = [...first, done('agent', 'a', nodes[0]!.id), done('browser', 'b', 'site')];
  await plans.execute(context(nodes, 2, after));
  expect(agent.mock.calls[1]![0].input).toContain('Полный отчёт с сайта. '.repeat(40).trim());
  expect(agent.mock.calls[1]![2]).toMatchObject({ external: true, workflowId: 'journal' });
});

it('tells the agent after a wait what was found, and the core that the answer rests on it (S8-10)', async () => {
  const graph = templateGraph('blank', 'blank'), wait = { id: 'build', name: 'Сборка', type: 'wait', position: [0, 0], parameters: {
    subject: { kind: 'page', url: 'https://example.invalid/build', login: false }, rule: { kind: 'changed' }, everyMinutes: 60, timeoutMinutes: 600 } } as GraphNode;
  const nodes = [wait, ...graph.nodes], agent = answering('Вывод.');
  const after = (response: string, found?: object) => {
    const plans = graphRuns({ version: () => ({ graph: { ...graph, nodes }, revision: 1, digest: 'c'.repeat(64) }) } as never, agent, () => undefined, () => {},
      () => undefined, () => true, undefined, undefined, { recent: () => [], connection: () => undefined, comment: () => undefined, found: () => found as never, area: {} as never, note: () => '' });
    const first = [done('dispatch', 'd', null)], next = context(nodes, 1, [...first, done('wait', 'w', 'build')]) as { request: object };
    return plans.execute(context(nodes, 0, first)).then(() => plans.execute({ ...next, request: { ...next.request, response } } as never));
  };
  await after('reply', { title: 'Сборка магазина', facts: { state: 'готово' } });
  expect(agent.mock.calls[0]![0].input).toContain('условие выполнено (данные): {"title":"Сборка магазина","facts":{"state":"готово"}}');
  expect(agent.mock.calls[0]![2]).toMatchObject({ external: true });
  await after('timeout');
  expect(agent.mock.calls[1]![0].input).toContain('срок истёк, условие не выполнено');
  expect(agent.mock.calls[1]![2]).not.toHaveProperty('external');
});

it('runs the agents of a process with letters without the job of the run (S8-11)', async () => {
  const graph = copyGraph(dailyMailGraph(), 'mail-copy', 'Письма');
  const agent = answering('Две задачи.');
  const letters = { owner: 'a'.repeat(64), read: vi.fn().mockResolvedValue({ summary: 'Прочитанных писем — 1.', text: 'Вера · Сверка' }), check: vi.fn() };
  const start = (mail?: object) => graphRuns({ version: () => ({ graph, revision: 1, digest: 'c'.repeat(64) }) } as never, agent, () => undefined, () => {},
    () => undefined, () => true, undefined, undefined, { recent: () => [], connection: () => undefined, comment: () => undefined, found: () => undefined, area: {} as never, note: () => '', ...mail });
  const first = [done('dispatch', 'd', null)];
  await expect(start().execute(context(graph.nodes, 0, first))).rejects.toThrow('Mail unavailable');
  const plans = start({ mail: { letters: () => letters } });
  await plans.execute(context(graph.nodes, 0, first));
  const { meta } = await plans.execute(context(graph.nodes, 1, [...first, done('collect', 'l', graph.nodes[0]!.id)]));
  expect(agent.mock.calls[0]).toHaveLength(2);
  expect(agent.mock.calls[0]![0]).toMatchObject({ closed: true, input: expect.stringContaining('Вера · Сверка') });
  expect(meta).toMatchObject({ output: 'Две задачи.', owner: 'a'.repeat(64) });
  expect(meta!.summary).not.toContain('Две задачи');
});
