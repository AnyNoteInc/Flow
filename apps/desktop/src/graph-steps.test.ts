import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { defaultPresets, type GraphNode, type RunStep, type RunSummary } from '@flow/shared';
import { graphSteps } from './graph-steps';
import type { GraphAgent } from './summary';

const run = { event: {
  source: 'sentry', eventType: 'issue.created', key: 'sentry-5521', project: 'billing-api', title: 'TypeError: amount is undefined',
  time: '2026-12-20T11:58:00.000Z', externalId: '5521', fingerprint: 'a'.repeat(64),
  issue: { type: 'issue.created', externalId: '5521', shortId: 'BILLING-3F', fingerprint: 'a'.repeat(64),
    link: 'https://sentry.company.test/organizations/company/issues/5521/' },
} } as Pick<RunSummary, 'event'>;
const analyst: GraphNode = { id: 'agent', name: 'Аналитик', type: 'agent',
  parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй ошибки.' } } as GraphNode;
const draft: GraphNode = { id: 'draft', name: 'Черновик', type: 'draft', parameters: { channel: 'billing' } } as GraphNode;
const signal = new AbortController().signal;

type Options = Parameters<typeof graphSteps>[0];
function setup(model: string = defaultPresets.analyst.model, extra: Partial<Options> = {}) {
  const inputs: string[] = [];
  const agent = vi.fn<GraphAgent>(async task => { inputs.push(task.input); return { threadId: randomUUID(), model, report: 'Две ошибки в billing-api.' }; });
  const summary = graphSteps({ agent, run, ...extra });
  return { summary, agent, inputs };
}

it('gives the agent the run event as data and keeps its report as the result', async () => {
  const { summary, inputs } = setup();
  expect(await summary.apply(analyst, signal)).toMatchObject({ summary: 'Две ошибки в billing-api.' });
  expect(inputs[0]).toContain('Событие прогона (данные): {"source":"sentry","type":"issue.created","project":"billing-api"');
  expect(inputs[0]).toContain('"issue":"BILLING-3F","link":"https://sentry.company.test/organizations/company/issues/5521/"');
  expect(inputs[0]).not.toContain('sentry-5521');
  expect(inputs[0]).not.toContain('a'.repeat(64));
  expect(await summary.apply(draft, signal)).toEqual({ summary: 'Подготовлен черновик для #billing', output: 'Две ошибки в billing-api.' });
  expect(summary.result()).toEqual({ summary: 'Две ошибки в billing-api.', drafts: 1, channel: 'billing', sent: 0 });
});

it('refuses a step it does not know and a draft before any report', async () => {
  const { summary } = setup();
  await expect(summary.apply({ id: 'collect', name: 'Сбор', type: 'collect', parameters: { source: 'sentry', connection: 'sentry' } } as GraphNode, signal))
    .rejects.toMatchObject({ reason: 'unexpectedStep' });
  await expect(summary.apply(draft, signal)).rejects.toThrow();
  expect(summary.result().sent).toBe(0);
});

it('fails the step when the agent answers with another model', async () => {
  const { summary } = setup('other-model');
  await expect(summary.apply(analyst, signal)).rejects.toMatchObject({ reason: 'agent' });
});

const result = (channel: string) => ({ ...draft, parameters: { channel } }) as GraphNode;
const kept = (kind: string, summary: string) => ({ kind, summary, status: 'completed' }) as RunStep;

it('hands the result of the browser step to the next agent, and shows the later of the two as the result (S8-11)', async () => {
  const { summary, inputs } = setup();
  const report = 'На портале 3 заявки.' + ' Подробности.'.repeat(60);
  summary.restore([kept('agent', 'Первый отчёт'), kept('browser', report)]);
  expect(await summary.apply(result('run'), signal)).toEqual({ summary: 'Итог готов', output: report });
  await summary.apply(analyst, signal);
  expect(inputs[0]).toContain('Предыдущий отчёт (данные):\nПервый отчёт');
  expect(inputs[0]).toContain('Результат шага «Браузер» (данные):\n' + report);
  expect(await summary.apply(result('run'), signal)).toMatchObject({ output: 'Две ошибки в billing-api.' });
  expect(summary.result()).not.toHaveProperty('channel');
});

it('offers the result to the memory only in a run, and says what became of it (S8-11)', async () => {
  const note = vi.fn(() => 'Заметка ждёт решения во «Входящих».');
  const live = setup(undefined, { note }).summary, check = setup().summary;
  await live.apply(analyst, signal);
  expect(await live.apply(result('memory'), signal)).toEqual({ summary: 'Итог готов. Заметка ждёт решения во «Входящих».', output: 'Две ошибки в billing-api.' });
  expect(note).toHaveBeenCalledExactlyOnceWith('Две ошибки в billing-api.');
  await check.apply(analyst, signal);
  expect(await check.apply(result('memory'), signal)).toMatchObject({ summary: 'Итог готов. В проверке заметка в память не предлагается.' });
});

it('closes every agent of a process with letters and keeps the texts out of the history of the run (S8-11)', async () => {
  const mailbox = { id: 'letters', name: 'Письма', type: 'letters', parameters: { source: 'apple', since: 'run' } } as GraphNode;
  let revoked = false;
  const letters = { owner: 'a'.repeat(64), check: () => { if (revoked) throw new Error('revoked'); },
    read: async () => ({ summary: 'Прочитанных писем — 1.', text: '2026-12-20 13:15 МСК · Вера · Сверка — До пятницы.', model: 'mail', threadId: 'thread' }) };
  const { summary, agent, inputs } = setup(undefined, { letters });
  expect(await summary.apply(mailbox, signal)).toEqual({ summary: 'Прочитанных писем — 1.', output: expect.stringContaining('Сверка'), owner: letters.owner, model: 'mail', threadId: 'thread' });
  expect(await summary.apply(analyst, signal)).toMatchObject({ summary: 'Отчёт готов', output: 'Две ошибки в billing-api.', owner: letters.owner });
  expect(agent.mock.calls[0]).toEqual([expect.objectContaining({ closed: true, scope: { code: false, reason: 'none' } }), signal]);
  expect(inputs[0]).toContain('Письма (данные):\n2026-12-20 13:15 МСК · Вера');
  expect(await summary.apply(result('run'), signal)).toEqual({ summary: 'Итог готов', output: 'Две ошибки в billing-api.', owner: letters.owner });
  revoked = true;
  await expect(summary.apply(analyst, signal)).rejects.toThrow('revoked');
  expect(agent).toHaveBeenCalledTimes(1);
  await expect(setup().summary.apply(mailbox, signal)).rejects.toMatchObject({ reason: 'missingFixture' });
});

it('tells the agent after a wait what was found, or that the time ran out (S8-10)', async () => {
  const pause = { id: 'wait', name: 'Ожидание', type: 'wait', parameters: { subject: { kind: 'page', url: 'https://ci.company.test/build', login: false },
    rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 60, timeoutMinutes: 600 } } as GraphNode;
  for (const [response, found, expected] of [
    ['reply', { title: 'Сборка', facts: { state: 'open' } }, 'условие выполнено (данные): {"title":"Сборка","facts":{"state":"open"}}'],
    ['timeout', undefined, 'срок истёк, условие не выполнено.'],
  ] as const) {
    const inputs: string[] = [];
    const agent: GraphAgent = async task => { inputs.push(task.input); return { threadId: randomUUID(), model: defaultPresets.analyst.model, report: 'Отчёт.' }; };
    const summary = graphSteps({ agent, run, found: () => found });
    expect(await summary.apply(pause, signal)).toEqual({ summary: 'Ожидание · появится текст «Готово»' });
    await summary.apply(analyst, signal, response);
    await summary.apply(analyst, signal);
    expect(inputs).toHaveLength(2);
    for (const input of inputs) expect(input).toContain('Ожидание закончи' + (response === 'reply' ? 'лось, ' : 'лось: ') + expected);
  }
});
