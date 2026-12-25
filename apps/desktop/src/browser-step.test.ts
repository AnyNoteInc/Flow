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
        if (row && !['sent', 'done'].includes(row.phase)) row.phase = next;
      },
      retry: (id: string) => {
        const row = rows.get(id)!;
        row.attempts++;
        if (row.phase !== 'sent') row.phase = 'open';
        return row;
      },
      stranded: () => [...rows.values()].filter(row => row.phase !== 'done'),
      done: (id: string) => { rows.get(id)!.phase = 'done'; },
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
  const make = (agent: BrowserStepOptions['agent']) => browserSteps({
    db: db as never, queue: () => queue as never, tools: tools as never, agent, vault: vault as never,
    restoreTokens: vi.fn(async () => {}), log: () => {},
  });
  const context = { run, request: { nodeId: 'site', executionId: '41',
    resumeUrl: 'http://127.0.0.1:4200/webhook-waiting/41?signature=' + token }, signal: new AbortController().signal, previous: [] };
  const answer = { threadId: '33333333-3333-4333-8333-333333333333', model: 'gpt-5.5', report: 'Сводка записана.' };
  return { db, queue, tools, pending, make, context, answer, rows };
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
