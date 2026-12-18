import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRedactor } from '@flow/logging';
import type { Storage } from '@flow/db';
import type { GraphAgentTask, RunStep, RunSummary } from '@flow/shared';
import type { ProcessMemories } from './process-memory';
import { reflectionInput, runLessons } from './run-lessons';

function fixture() {
  const id = randomUUID();
  const run = { id, workflowId: 'sentry-fix', status: 'completed', event: {
    source: 'sentry', project: 'billing', issue: { shortId: 'PAY-241', externalId: '241', link: 'https://sentry.invalid/issues/241/' },
  } } as RunSummary;
  function step(kind: RunStep['kind']): RunStep {
    return { id: randomUUID(), runId: id, kind, status: 'completed', startedAt: new Date().toISOString(),
      model: 'default', threadId: randomUUID(), summary: 'Итог', finishedAt: new Date().toISOString() };
  }
  const steps = [step('develop'), step('review'), step('develop'), step('review'), step('decision')];
  const receipt = (round: number, decision: 'approve' | 'reject' | 'return') => ({
    round, decision, card: randomUUID(), comment: decision === 'return' ? 'Исправь сводку.' : null, edited: false,
    draft: undefined, proof: { author: steps[2 * round - 2]!.threadId!, reviewer: steps[2 * round - 1]!.threadId!, digest: '0'.repeat(64) },
  });
  const feedback = [receipt(2, 'approve')];
  const access = { epoch: vi.fn(() => 1), repo: () => true, enabled: () => true, application: () => true };
  const db = { access, runs: { mode: 'replay', detail: () => ({ steps }) }, inbox: { feedback: () => feedback } } as unknown as Storage;
  const propose = vi.fn();
  const memories = { session: () => ({ current: () => true, propose }) } as unknown as ProcessMemories;
  const redactor = createRedactor();
  redactor.protect('forbidden-sample');
  const answer = { model: 'default', threadId: randomUUID(), report: JSON.stringify({ proposals: [
    { category: 'lesson', target: 'author', reason: 'Повторное ревью.', text: 'Проверять заранее.' },
  ] }) };
  const agent = vi.fn<(task: GraphAgentTask, signal: AbortSignal) => Promise<typeof answer>>().mockResolvedValue(answer);
  const log = vi.fn();
  const check = vi.fn();
  const lessons = runLessons(db, memories, check, agent, redactor, { log });
  return { run, lessons, feedback, receipt, steps, step, answer, agent, propose, log, check, access };
}

it('uses only a signed result, selects the decision behind an edit, return or rejection and discards unrelated proof', () => {
  const f = fixture();
  const selection = () => reflectionInput(f.steps, f.feedback, createRedactor());
  expect(selection()?.step).toBe(f.steps[1]!.id);
  f.feedback.unshift(f.receipt(1, 'return'));
  f.steps.splice(2, 0, f.step('decision'));
  expect(selection()).toMatchObject({ author: false, step: f.steps[2]!.id, input: expect.stringContaining('Исправь сводку.') });
  Object.assign(f.feedback[1]!, { edited: true, draft: 'Итог подтверждён.' });
  expect(selection()).toMatchObject({ preference: true, input: expect.stringContaining('Итог подтверждён.') });
  f.feedback[1]!.decision = 'reject';
  expect(selection()).toMatchObject({ preference: false, step: f.steps[5]!.id, input: expect.stringContaining('отказа') });
  f.feedback[1]!.proof.author = randomUUID();
  expect(selection()).toBeUndefined();
});

it('offers an external candidate with the actual review source and no tool lease or profile', async () => {
  const f = fixture();
  await f.lessons.reflect(f.run);
  expect(f.agent.mock.calls[0]).toHaveLength(2);
  expect(Object.keys(f.agent.mock.calls[0]![0]).sort()).toEqual(['input', 'model', 'prompt', 'role', 'threadId']);
  expect(f.propose).toHaveBeenCalledWith(expect.objectContaining({
    source: { kind: 'step', step: f.steps[1]!.id, id: f.run.id, internal: false, repo: 'billing-api', external: 'yes' },
  }), 'Повторное ревью.');
});

it.each(['cancel', 'session', 'permissions', 'sensitive', 'output', 'source', 'transport', 'malformed'])(
  'keeps the terminal result intact and writes no candidate on %s', async failure => {
    const f = fixture();
    if (failure === 'sensitive') f.steps[1]!.summary = 'x'.repeat(105) + 'forbidden-sample';
    if (failure === 'output') f.answer.report = f.answer.report.replace('заранее', 'forbidden-sample');
    if (failure === 'source') f.answer.report = f.answer.report.replace('"target"', '"repo":"x","target"');
    if (failure === 'malformed') f.answer.report = '{';
    if (failure === 'transport') f.agent.mockRejectedValueOnce(new Error('forbidden-sample'));
    const pending = f.lessons.reflect(f.run);
    if (failure === 'cancel') f.lessons.close();
    if (failure === 'session') f.check.mockImplementation(() => { throw new Error('Session changed'); });
    if (failure === 'permissions') f.access.epoch.mockReturnValue(2);
    await pending;
    expect(f.propose).not.toHaveBeenCalled();
    expect(f.run.status).toBe('completed');
    expect(JSON.stringify(f.log.mock.calls)).not.toContain('forbidden-sample');
    if (failure === 'sensitive') expect(f.agent).not.toHaveBeenCalled();
  });
