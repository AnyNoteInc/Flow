import { createRedactor } from '@flow/logging';
import { describe, expect, it, vi } from 'vitest';
import type { RunCardKind, RunCardOutcome } from './browser-tools';
import { browserSteps, type BrowserStepOptions } from './browser-step';
import { SecretError } from './secrets';

// S7-09: the browser step's orchestration with stand-ins for the database, the queue, the tools and the agent.
const runId = '11111111-1111-4111-8111-111111111111';
const stepId = '22222222-2222-4222-8222-222222222222';
const token = 'a'.repeat(64);
const digest = 'c'.repeat(64);

function world(phase = 'open') {
  const run = { id: runId, workflowId: 'journal', status: 'waiting', version: { revision: 1, digest } };
  const rows = new Map<string, { stepId: string; runId: string; nodeId: string; executionId: string; workflow: string;
    graphDigest: string; resumeCipher: Uint8Array; phase: string; attempts: number }>();
  const secrets = new Map<string, string>();
  const pending: { id: string; kind: RunCardKind }[] = [];
  const db = {
    runs: {
      get: () => run,
      detail: () => ({ steps: [] }),
      activeStep: () => ({ id: stepId, kind: 'browser', status: 'running', nodeId: 'site' }),
      binding: () => ({ executionId: '41', workflow: 'workflow1' }),
      resume: vi.fn(),
    },
    graphs: { get: () => ({ graph: { name: 'Журнал', nodes: [{ id: 'site', type: 'browser',
      parameters: { url: 'http://127.0.0.1:4100/journal', task: 'Запиши сводку.', signin: 'saved' } }] } }) },
    browserSteps: {
      begin: (input: { stepId: string }) => { rows.set(input.stepId, { ...input, phase, attempts: 1 } as never); },
      get: (id: string) => rows.get(id),
      phase: (id: string, next: string) => {
        const row = rows.get(id);
        if (row && !['sent', 'done'].includes(row.phase) && (row.phase !== 'sending' || next === 'sent')) row.phase = next;
      },
      unsent: (id: string) => { const row = rows.get(id)!; if (row.phase === 'sending') row.phase = 'working'; },
      retry: (id: string) => {
        const row = rows.get(id)!;
        row.attempts++;
        if (!['sending', 'sent'].includes(row.phase)) row.phase = 'open';
        return row;
      },
      stranded: () => [...rows.values()].filter(row => row.phase !== 'done'),
      done: (id: string) => { rows.get(id)!.phase = 'done'; rows.get(id)!.resumeCipher = new Uint8Array(); },
      finishRun: vi.fn((id: string) => {
        for (const row of rows.values()) if (row.runId === id) { row.phase = 'done'; row.resumeCipher = new Uint8Array(); }
      }),
    },
  };
  const queue = { resume: vi.fn((_id: string, apply: () => void) => apply()), cancel: vi.fn(), fail: vi.fn(), recovering: () => false };
  const tools = {
    step: () => ({
      open: async () => ({ tabId: 'tab' }), login: async () => ({ filled: true }), signin: () => ({ cardId: 'signin' }),
      waiting: () => [...pending], tab: () => undefined,
    }),
    endRun: vi.fn(),
  };
  const vault = {
    put: async (name: string, value: string) => { secrets.set(name, value); },
    resolve: async (_ref: string, names: Set<string>) => {
      const value = secrets.get([...names][0]!);
      if (value === undefined) throw new SecretError('missing');
      return value;
    },
  };
  const redactor = createRedactor();
  const make = (agent: BrowserStepOptions['agent']) => browserSteps({
    db: db as never, queue: () => queue as never, tools: tools as never, agent, vault: vault as never, redactor,
    restoreTokens: vi.fn(async () => {}), log: () => {},
  });
  const context = { run, request: { nodeId: 'site', executionId: '41',
    resumeUrl: 'http://127.0.0.1:4200/webhook-waiting/41?signature=' + token }, signal: new AbortController().signal, previous: [] };
  const answer = { threadId: '33333333-3333-4333-8333-333333333333', model: 'gpt-5.5', report: 'Сводка записана.' };
  return { redactor, db, queue, tools, pending, make, context, answer, rows };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

describe('browser step', () => {
  it('cancels the run when the person rejects a card while the agent turn still runs', async () => {
    const w = world();
    const steps = w.make(async () => {
      // The agent asks to send a form and goes on reading; meanwhile the person rejects it and the card goes.
      w.pending.push({ id: 'submit', kind: 'submit' });
      w.pending.length = 0;
      steps.decided(runId, 'submit', 'submit', 'reject');
      return w.answer;
    });
    await steps.start(w.context as never);
    await settle();
    expect(w.queue.cancel).toHaveBeenCalledWith(runId);
    expect(w.queue.resume).not.toHaveBeenCalled();
  });

  it('keeps the whole report without a password the vault knows (S8-11)', async () => {
    const w = world(), report = 'На странице открыт доступ весна-река-42. ' + 'Прочитана заявка. '.repeat(60).trim();
    w.redactor.protect('весна-река-42');
    await w.make(async () => ({ ...w.answer, report })).start(w.context as never);
    await settle();
    const [, meta] = w.db.runs.resume.mock.calls[0]!;
    expect(meta.output).toHaveLength(report.length - 'весна-река-42'.length + '[скрыто]'.length);
    expect(meta.output).not.toContain('весна-река');
    expect(meta.summary).toBe(meta.output.slice(0, 500));
  });

  it.each<[RunCardOutcome, 'cancel' | 'fail']>([['expire', 'cancel'], ['unknown', 'fail']])(
    'stops the run on %s decided during the turn', async (outcome, stopped) => {
      const w = world();
      const steps = w.make(async () => {
        steps.decided(runId, 'submit', 'submit', outcome);
        return w.answer;
      });
      await steps.start(w.context as never);
      await settle();
      expect(w.queue[stopped]).toHaveBeenCalledWith(runId);
      expect(w.queue.resume).not.toHaveBeenCalled();
    });

  it('marks an approved form sent and, after a restart, resumes the step without doing its task again', async () => {
    const w = world();
    const agent = vi.fn(async () => {
      steps.decided(runId, 'submit', 'submit', 'approve');
      return w.answer;
    });
    // The application closes after the form went, before the step resumed its execution.
    const parked = vi.spyOn(w.db.runs, 'get').mockReturnValue({ ...w.db.runs.get(), status: 'running' });
    const steps = w.make(agent);
    await steps.start(w.context as never);
    await settle();
    expect(w.rows.get(stepId)!.phase).toBe('sent');
    steps.close();
    parked.mockRestore();

    const again = vi.fn(async () => w.answer);
    const restarted = w.make(again);
    const address = await restarted.reopen(w.db.runs.get() as never, 4300);
    expect(address).toBe('http://127.0.0.1:4300/webhook-waiting/41?signature=' + token);
    await settle();
    expect(again).not.toHaveBeenCalled();
    expect(w.queue.resume).toHaveBeenCalledOnce();
    expect(w.db.runs.resume).toHaveBeenCalledWith(runId, { summary: expect.stringContaining('до перезапуска') });
    expect(w.rows.get(stepId)!.phase).toBe('done');
  });

  it('does not do the task again when the application closed while the form was going', async () => {
    const w = world();
    const steps = w.make(() => new Promise(() => {}));
    expect(steps.sending(runId, 'submit')).toBe(false);
    await steps.start(w.context as never);
    await settle();
    expect(steps.sending(runId, 'submit')).toBe(true);
    steps.close();
    const again = vi.fn(async () => w.answer);
    expect(await w.make(again).reopen(w.db.runs.get() as never, 4300)).toBeUndefined();
    await settle();
    expect(again).not.toHaveBeenCalled();
    expect(w.queue.resume).not.toHaveBeenCalled();
  });

  it('erases the sealed resume address of a step that ends without success', async () => {
    // The person rejected a card: the run is cancelled and ends.
    const rejected = world();
    const steps = rejected.make(() => new Promise(() => {}));
    await steps.start(rejected.context as never);
    await settle();
    expect(rejected.rows.get(stepId)!.resumeCipher.length).toBeGreaterThan(0);
    steps.ended(rejected.db.runs.get() as never);
    expect(rejected.rows.get(stepId)).toMatchObject({ phase: 'done', resumeCipher: new Uint8Array() });

    // The step failed, and so did its run.
    const failed = world();
    const status = vi.spyOn(failed.db.runs, 'get');
    const broken = failed.make(async () => { status.mockReturnValue({ ...failed.db.runs.get(), status: 'failed' }); throw new Error('Unknown submit'); });
    await broken.start(failed.context as never);
    await settle();
    expect(failed.queue.fail).not.toHaveBeenCalled();
    expect(failed.rows.get(stepId)).toMatchObject({ phase: 'done', resumeCipher: new Uint8Array() });

    // A restart while the form was going: the step gives up and its address goes with it.
    const sending = world();
    const flying = sending.make(() => new Promise(() => {}));
    await flying.start(sending.context as never);
    await settle();
    flying.sending(runId, 'submit');
    flying.close();
    expect(sending.rows.get(stepId)!.resumeCipher.length).toBeGreaterThan(0);
    expect(await sending.make(async () => sending.answer).reopen(sending.db.runs.get() as never, 4300)).toBeUndefined();
    expect(sending.rows.get(stepId)).toMatchObject({ phase: 'done', resumeCipher: new Uint8Array() });

    // Three restarts are enough.
    const tired = world();
    const again = tired.make(() => new Promise(() => {}));
    await again.start(tired.context as never);
    await settle();
    again.close();
    tired.rows.get(stepId)!.attempts = 3;
    expect(await tired.make(async () => tired.answer).reopen(tired.db.runs.get() as never, 4300)).toBeUndefined();
    expect(tired.rows.get(stepId)).toMatchObject({ phase: 'done', resumeCipher: new Uint8Array() });
  });

  it('prepares the form again after a restart when the page had answered that it did not go', async () => {
    const w = world();
    const steps = w.make(() => new Promise(() => {}));
    await steps.start(w.context as never);
    await settle();
    steps.sending(runId, 'submit');
    steps.decided(runId, 'submit', 'submit', 'stale');
    steps.close();
    expect(await w.make(async () => w.answer).reopen(w.db.runs.get() as never, 4300)).toContain('/webhook-waiting/41');
  });

  it.each<[RunCardOutcome, 'resume' | 'fail']>([['approve', 'resume'], ['unknown', 'fail']])(
    'waits for a form on its way when the turn ends before the page answers: %s', async (outcome, ended) => {
      const w = world();
      const steps = w.make(async () => { steps.sending(runId, 'submit'); return w.answer; });
      await steps.start(w.context as never);
      await settle();
      expect(w.queue.resume).not.toHaveBeenCalled();
      expect(w.rows.get(stepId)!.phase).toBe('sending');
      steps.decided(runId, 'submit', 'submit', outcome);
      await settle();
      expect(w.queue[ended].mock.calls[0]?.[0]).toBe(runId);
      if (ended === 'fail') expect(w.queue.resume).not.toHaveBeenCalled();
    });

  it('keeps a form on its way when another card of the run goes stale', async () => {
    const w = world();
    const steps = w.make(() => new Promise(() => {}));
    await steps.start(w.context as never);
    await settle();
    steps.sending(runId, 'first');
    steps.decided(runId, 'second', 'submit', 'stale');
    expect(w.rows.get(stepId)!.phase).toBe('sending');
    steps.decided(runId, 'first', 'submit', 'unknown');
    steps.decided(runId, 'third', 'submit', 'stale');
    expect(w.rows.get(stepId)!.phase).toBe('sending');
    steps.close();
  });

  it('gives the agent another turn when the approved form no longer matched the page', async () => {
    const w = world();
    const inputs: string[] = [];
    const steps = w.make(async task => {
      inputs.push(task.input);
      steps.decided(runId, 'submit-' + inputs.length, 'submit', inputs.length === 1 ? 'stale' : 'approve');
      return w.answer;
    });
    await steps.start(w.context as never);
    await settle();
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain('форма не отправлена');
    expect(w.queue.resume).toHaveBeenCalledOnce();
  });
});
