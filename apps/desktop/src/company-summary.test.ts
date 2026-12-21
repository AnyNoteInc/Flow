import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { defaultPresets, type GraphNode, type RoutedEvent, type RunSummary, type ServiceConnection } from '@flow/shared';
import { companySummary } from './company-summary';
import type { GraphAgent } from './summary';

const now = Date.UTC(2026, 11, 20, 12);
const run = { event: {
  source: 'sentry', eventType: 'issue.created', key: 'sentry-5521', project: 'billing-api', title: 'TypeError: amount is undefined',
  time: '2026-12-20T11:58:00.000Z', externalId: '5521', fingerprint: 'a'.repeat(64),
  issue: { type: 'issue.created', externalId: '5521', shortId: 'BILLING-3F', fingerprint: 'a'.repeat(64),
    link: 'https://sentry.company.test/organizations/company/issues/5521/' },
} } as Pick<RunSummary, 'event'>;
const other = { ...run.event, key: 'sentry-5522', title: 'Timeout in ledger', externalId: '5522' } as RoutedEvent;
const sentry: ServiceConnection = { kind: 'sentry', name: 'sentry', origin: 'https://sentry.company.test/', organization: 'company', projects: ['billing-api'],
  token: '${secret:company.sentry.token}' };
const collect: GraphNode = { id: 'collect', name: 'Сбор', type: 'collect', parameters: { source: 'sentry', connection: 'sentry' } } as GraphNode;
const analyst: GraphNode = { id: 'agent', name: 'Аналитик', type: 'agent',
  parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй ошибки.' } } as GraphNode;
const draft: GraphNode = { id: 'draft', name: 'Черновик', type: 'draft', parameters: { channel: 'billing' } } as GraphNode;
const signal = new AbortController().signal;

function setup(model: string = defaultPresets.analyst.model, comment?: (body: string) => string | undefined) {
  const inputs: string[] = [];
  const agent = vi.fn<GraphAgent>(async task => { inputs.push(task.input); return { threadId: randomUUID(), model, report: 'Две ошибки в billing-api.' }; });
  const recent = vi.fn(() => [other, run.event as RoutedEvent]);
  const summary = companySummary({ agent, run, recent, now: () => now, ...(comment && { comment }),
    connection: name => name === 'sentry' ? sentry : undefined });
  return { summary, agent, recent, inputs };
}

it('collects the delivered events of the run project and gives the agent the run event as data', async () => {
  const { summary, recent, inputs } = setup();
  expect(await summary.apply(collect, signal)).toEqual({ summary: 'Получено событий — 2' });
  expect(recent).toHaveBeenCalledWith('sentry', 'billing-api', now - 24 * 60 * 60 * 1000);
  expect(await summary.apply(analyst, signal)).toMatchObject({ summary: 'Две ошибки в billing-api.' });
  expect(inputs[0]).toContain('Событие прогона (данные): {"source":"sentry","type":"issue.created","project":"billing-api"');
  expect(inputs[0]).toContain('"issue":"BILLING-3F","link":"https://sentry.company.test/organizations/company/issues/5521/"');
  expect(inputs[0]).toContain('Timeout in ledger');
  expect(inputs[0]).not.toContain('sentry-5521');
  expect(inputs[0]).not.toContain('a'.repeat(64));
  expect(await summary.apply(draft, signal)).toEqual({ summary: 'Подготовлен черновик для #billing' });
  expect(summary.result()).toEqual({ summary: 'Две ошибки в billing-api.', drafts: 1, channel: 'billing', events: 2, sent: 0 });
});

it('reads only a saved connection of the node source and refuses a draft before any report', async () => {
  const { summary, recent } = setup();
  await expect(summary.apply({ ...collect, parameters: { source: 'jira', connection: 'sentry' } } as GraphNode, signal)).rejects.toThrow();
  await expect(summary.apply({ ...collect, parameters: { source: 'sentry', connection: 'other' } } as GraphNode, signal)).rejects.toThrow();
  expect(recent).not.toHaveBeenCalled();
  await expect(summary.apply(draft, signal)).rejects.toThrow();
  expect(summary.result().sent).toBe(0);
});

it('fails the step when the agent answers with another model', async () => {
  const { summary } = setup('other-model');
  await expect(summary.apply(analyst, signal)).rejects.toMatchObject({ reason: 'agent' });
});

it('turns the draft for the channel jira into a comment card, and keeps it a draft when the run has no issue', async () => {
  const jira = { ...draft, parameters: { channel: 'jira' } } as GraphNode;
  const comment = vi.fn<(body: string) => string | undefined>(() => 'PAY-12');
  const { summary } = setup(undefined, comment);
  await summary.apply(analyst, signal);
  expect(await summary.apply(draft, signal)).toEqual({ summary: 'Подготовлен черновик для #billing' });
  expect(comment).not.toHaveBeenCalled();
  expect(await summary.apply(jira, signal)).toEqual({ summary: 'Комментарий к PAY-12 ждёт решения во «Входящих»' });
  expect(comment).toHaveBeenCalledWith('Две ошибки в billing-api.');
  comment.mockReturnValue(undefined);
  expect(await summary.apply(jira, signal)).toEqual({ summary: 'Подготовлен черновик для #jira' });
});
