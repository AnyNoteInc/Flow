import { createHash } from 'node:crypto';
import { reviewPayload } from '@flow/shared';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import type { NodeRequest, RunStep } from '@flow/shared';
import { createRunQueue, type RunQueue } from './queue.js';
import { openBridge } from './bridge.js';

const input = (key: string) => ({ source: 'sentry' as const, key, title: 'Sample', project: 'test', time: new Date().toISOString() });
const available = [{ name: 'sentry-fix' as const, id: 'workflow1', path: 'flow-test' }];
let storage: Storage;
let root: string;
let queue: RunQueue;
let status = 'running';
let counter = 0;
const client = {
  port: 4234,
  request: vi.fn(async (_method: string, path: string) => ({ id: path.split('/')[1], workflowId: 'workflow1', status })),
  webhook: vi.fn(async () => ({ executionId: String(++counter) })),
  resume: vi.fn(async () => { status = 'running'; }),
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-queue-'));
  mkdirSync(join(root, 'state'));
  mkdirSync(join(root, 'backups'));
  storage = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../db/migrations') });
  vi.clearAllMocks();
  counter = 0;
  status = 'running';
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' }, meta: { summary: 'Done' } }) });
  queue.connect(client, available);
});
afterEach(async () => {
  await queue.close();
  storage.close();
  rmSync(root, { recursive: true, force: true });
});

it('deduplicates atomically, enforces the slot limit, and respects priority and FIFO', async () => {
  const { run } = queue.enqueue('sentry-fix', input('1'));
  expect(queue.enqueue('sentry-fix', input('1')).created).toBe(false);
  const last = queue.enqueue('sentry-fix', input('2')).run;
  const next = queue.enqueue('sentry-fix', input('3'), 5).run;
  const tie = queue.enqueue('sentry-fix', input('4'), 5).run;
  expect(client.webhook).toHaveBeenCalledTimes(1);
  expect(storage.runs.get(last.id).status).toBe('queued');
  for (const item of [run, next, tie, last]) {
    expect(storage.runs.get(item.id).status).toBe('running');
    status = 'success';
    await queue.reconcile();
    expect(storage.runs.get(item.id).status).toBe('completed');
  }
  expect(client.webhook).toHaveBeenCalledTimes(4);
  expect(storage.runs.list()).toHaveLength(4);
  expect(() => queue.enqueue('sentry-fix', input('bad'), 12)).toThrow();
  expect(queue.enqueue('sentry-fix', input('bad')).created).toBe(true);
});

it('keeps the whole answer of a step beside its first 500 characters, both without secrets (S8-11)', async () => {
  const report = 'Итог по PAY-241. '.repeat(200) + 'Authorization: Bearer abcdefgh1234567890';
  await queue.close();
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' }, meta: { summary: report, output: report } }) });
  queue.connect(client, available);
  const { run } = queue.enqueue('sentry-fix', input('1'));
  await queue.perform({ runId: run.id, executionId: '1', kind: 'checkout' });
  const step = storage.runs.detail(run.id).steps.at(-1)!;
  expect(step.summary).toBe(report.slice(0, 500));
  const output = storage.runs.output(run.id, step.id)!;
  expect(output.startsWith(report.slice(0, 3000))).toBe(true);
  expect(output).not.toContain('abcdefgh1234567890');
});

it('accepts only a callback bound to the active execution and reconciles after an engine crash', async () => {
  const steps: RunStep[] = [];
  queue.events.on('step', step => steps.push(step));
  const { run } = queue.enqueue('sentry-fix', input('1'));
  const node: NodeRequest = { runId: run.id, executionId: '1', kind: 'checkout' };
  await expect(queue.perform({ ...node, executionId: '5' })).rejects.toThrow();
  await queue.perform(node);
  expect(steps.map(value => value.status)).toEqual(['running', 'completed', 'running', 'completed']);
  expect(storage.runs.detail(run.id).steps.at(-1)).toMatchObject({ kind: 'checkout', summary: 'Done' });
  const next = queue.enqueue('sentry-fix', input('2')).run;
  queue.disconnect();
  expect(storage.runs.get(run.id).status).toBe('interrupted');
  expect(storage.runs.get(next.id).status).toBe('queued');
  await expect(queue.perform(node)).rejects.toThrow();
  queue.connect(client, available);
  await queue.reconcile();
  expect(storage.runs.get(next.id).status).toBe('running');
  status = 'crashed';
  await queue.reconcile();
  expect(storage.runs.get(next.id).status).toBe('interrupted');
});

it('does not free a slot until n8n confirms waiting, then queues a resume behind a running job', async () => {
  const first = queue.enqueue('sentry-fix', input('1')).run;
  const next = queue.enqueue('sentry-fix', input('2')).run;
  await queue.perform({ runId: first.id, executionId: '1', kind: 'checkout' });
  await queue.perform({ runId: first.id, executionId: '1', kind: 'develop' });
  await expect(queue.perform({ runId: first.id, executionId: '1', kind: 'approval',
    resumeUrl: 'http://127.0.0.1:4312/webhook-waiting/1?signature=' + 'a'.repeat(64) })).rejects.toThrow();
  await queue.perform({ runId: first.id, executionId: '1', kind: 'approval',
    resumeUrl: 'http://127.0.0.1:4234/webhook-waiting/1?signature=' + 'a'.repeat(64) });
  await queue.reconcile();
  expect(storage.runs.get(first.id).status).toBe('running');
  expect(() => queue.resume(first.id)).toThrow();
  status = 'waiting';
  await queue.reconcile();
  expect(storage.runs.get(first.id).status).toBe('waiting');
  expect(storage.runs.get(next.id).status).toBe('running');
  const before = queue.overview();
  expect(before.totals).toMatchObject({ waiting: 1, running: 1, replies: 0 });
  const revision = before.runs.find(row => row.id === first.id)!.revision;
  queue.resume(first.id);
  expect(queue.overview().totals).toMatchObject({ waiting: 0, running: 1, queued: 1 });
  expect(() => queue.control({ kind: 'cancel', runId: first.id, revision })).toThrow();
  expect(storage.runs.get(first.id).status).toBe('queued');
  expect(() => queue.resume(first.id)).toThrow();
  status = 'success';
  await queue.reconcile();
  expect(client.resume).toHaveBeenCalledTimes(1);
  expect(storage.runs.get(first.id).status).toBe('running');
  expect(client.webhook).toHaveBeenCalledTimes(2);
  const periods = queue.overview().periods.filter(period => period.runId === first.id);
  expect(periods.map(period => period.phase)).toEqual(['queued', 'running', 'waiting', 'queued', 'running']);
});

it('cancels pending and in-flight work exactly once and rejects stale callbacks', async () => {
  const first = queue.enqueue('sentry-fix', input('1')).run;
  const next = queue.enqueue('sentry-fix', input('2')).run;
  await queue.reconcile();
  queue.cancel(next.id);
  queue.cancel(first.id);
  queue.cancel(first.id);
  expect(storage.runs.list().every(item => item.status === 'cancelled')).toBe(true);
  expect(client.webhook).toHaveBeenCalledTimes(1);
  await queue.reconcile();
  expect(client.request.mock.calls.filter(([, path]) => path.endsWith('/stop'))).toHaveLength(1);
  await expect(queue.perform({ runId: first.id, executionId: '1', kind: 'checkout' })).rejects.toThrow();
});

it('authenticates callbacks before parsing and refuses arbitrary operations', async () => {
  const bridge = await openBridge(queue.perform);
  try {
    const { run } = queue.enqueue('sentry-fix', input('1'));
    const { port, token } = bridge.credentials;
    const send = (data: unknown, key = token) => fetch('http://127.0.0.1:' + port + '/v1/step', {
      method: 'POST', body: JSON.stringify(data), headers: { 'x-flow-node': key, 'content-type': 'application/json' },
    });
    const action = { runId: run.id, executionId: '1', kind: 'checkout' };
    expect((await send(action, 'wrong')).status).toBe(403);
    expect((await send({ ...action, command: 'unavailable' })).status).toBe(400);
    expect((await send({ ...action, kind: 'dispatch' })).status).toBe(400);
    expect((await send({ ...action, extra: 'x'.repeat(5000) })).status).toBe(413);
    expect(await (await send(action)).json()).toEqual({ runId: run.id, outcome: 'next' });
  } finally { await bridge.close(); }
});

it('never stops or dispatches steps for a foreign execution', async () => {
  client.request.mockResolvedValueOnce({ id: '1', workflowId: 'foreign', status: 'running' });
  const { run } = queue.enqueue('sentry-fix', input('mismatch'));
  await queue.reconcile();
  expect(storage.runs.get(run.id).status).toBe('failed');
  expect(client.request.mock.calls.some(([, path]) => path.endsWith('/stop'))).toBe(false);

  const other = queue.enqueue('sentry-fix', input('second')).run;
  await queue.reconcile();
  const payload = { runId: other.id, executionId: '2' };
  await expect(queue.perform({ ...payload, kind: 'publish' })).rejects.toThrow('Transition');
  await queue.perform({ ...payload, kind: 'checkout' });
  await expect(queue.perform({ ...payload, kind: 'checkout' })).rejects.toThrow('Transition');
  await expect(queue.perform({ ...payload, kind: 'decision' })).rejects.toThrow('Transition');
  expect(storage.runs.detail(other.id).steps.map(s => s.kind)).toEqual(['dispatch', 'checkout']);
});

it('keeps a slot until cancellation and cleanup settle', async () => {
  await queue.close();
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    cleanup: () => cleanup, execute: async () => { throw new Error(); } });
  queue.connect(client, available);
  const first = queue.enqueue('sentry-fix', input('first')).run;
  await queue.reconcile();
  queue.cancel(first.id);
  const second = queue.enqueue('sentry-fix', input('second')).run;
  try {
    expect(storage.runs.get(second.id).status).toBe('queued');
    expect(client.webhook).toHaveBeenCalledTimes(1);
  } finally { release(); }
  await queue.reconcile();
  expect(storage.runs.get(second.id).status).toBe('running');
});

it('redacts sample credentials before persistence, callbacks, IPC events and webhooks', async () => {
  await queue.close();
  const messages: unknown[] = [];
  const marker = 'sk-testSYNTHETICsample123';
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    execute: async ({ run }) => ({
      result: { runId: run.id, outcome: 'next', report: marker, diff: marker }, meta: { summary: marker },
    }),
  });
  queue.events.on('changed', value => messages.push(value));
  queue.events.on('log', value => messages.push(value));
  queue.events.on('step', value => messages.push(value));
  queue.connect(client, available);
  const { run } = queue.enqueue('sentry-fix', { ...input('masked'), title: 'Title ' + marker });
  const reply = await queue.perform({ runId: run.id, executionId: '1', kind: 'checkout' });
  const exposed = JSON.stringify([reply, storage.runs.list(), storage.runs.detail(run.id), messages, client.webhook.mock.calls]);
  expect(exposed).not.toContain(marker);
  expect(exposed).toContain('скрыто');
});

it('leaves jobs for unavailable workflows alone', async () => {
  const different = storage.runs.enqueue('engine-check', input('different'), 9).run;
  const targeted = queue.enqueue('sentry-fix', input('targeted'), 1).run;
  expect(storage.runs.get(targeted.id).status).toBe('running');
  expect(() => queue.cancel(different.id)).toThrow('Disabled workflow');
  expect(() => queue.control({ kind: 'cancel', runId: different.id, revision: 0 })).toThrow('Disabled workflow');
  expect(storage.runs.get(different.id).status).toBe('queued');
});

it('rejects a fabricated approval before a successful review and verification', async () => {
  const { rehearsal } = await import('./rehearsal.js');
  const requestApproval = vi.fn();
  await queue.close();
  for (const name of ['workspace/repos', 'workspace/worktrees']) mkdirSync(join(root, name), { recursive: true });
  const { randomUUID } = await import('node:crypto');
  queue = createRunQueue({ store: storage.runs, slots: 1, interval: 60_000, ...rehearsal({
    home: root, approval: requestApproval, decision: () => ({ choice: 'approved' }),
    agent: async ({ role, round, evidence, runId }) => ({
      ...(evidence ? { reviewed: createHash('sha256').update(reviewPayload(runId, round, evidence)).digest('hex') } :
        { patch: { path: 'checkout.json', content: JSON.stringify({ currency: 'RUB', preventDuplicateCharge: true, checkRepeatedSubmit: round > 1 }) } }),
      model: role === 'developer' ? 'replay-developer' : 'replay-reviewer',
      outcome: role === 'developer' ? 'fix' : 'return', report: 'Sample', threadId: randomUUID(),
    }),
  }) });
  queue.connect(client, available);
  const { run } = queue.enqueue('sentry-fix', input('flow'));
  const base = { runId: run.id, executionId: '1' };
  await queue.perform({ ...base, kind: 'checkout' });
  await queue.perform({ ...base, kind: 'develop' });
  expect((await queue.perform({ ...base, kind: 'review' })).outcome).toBe('return');
  await expect(queue.perform({ ...base, kind: 'approval',
    resumeUrl: 'http://127.0.0.1:4234/webhook-waiting/1?signature=' + '0'.repeat(64) })).rejects.toThrow('Transition');
  expect(requestApproval).not.toHaveBeenCalled();
  await queue.perform({ ...base, kind: 'develop' });
  expect((await queue.perform({ ...base, kind: 'review' })).outcome).toBe('return');
  await queue.perform({ ...base, kind: 'develop' });
  await expect(queue.perform({ ...base, kind: 'review' })).rejects.toThrow('Review round limit');
  await queue.reconcile();
  expect(storage.runs.get(run.id).status).toBe('failed');
  expect(storage.runs.detail(run.id).steps.filter(step => step.kind === 'develop')).toHaveLength(3);
  expect(requestApproval).not.toHaveBeenCalled();
});


it('interrupts a running operation on authenticated node disconnect and releases its lease', async () => {
  await queue.close();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    execute: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Interrupted')), { once: true });
      started();
    }),
  });
  queue.connect(client, available);
  const { run } = queue.enqueue('sentry-fix', input('disconnect'));
  const connection = new AbortController();
  const pending = queue.perform({ runId: run.id, executionId: '1', kind: 'checkout' }, connection.signal);
  await ready;
  connection.abort();
  await expect(pending).rejects.toThrow('Interrupted');
  await queue.reconcile();
  expect(storage.runs.get(run.id).status).toBe('interrupted');
  const next = queue.enqueue('sentry-fix', input('next'));
  expect(storage.runs.get(next.run.id).status).toBe('running');
});


it('resizes local slots for new work without cancelling current runs', async () => {
  const one = queue.enqueue('sentry-fix', input('slot-one')).run;
  const two = queue.enqueue('sentry-fix', input('slot-two')).run;
  expect(storage.runs.get(two.id).status).toBe('queued');
  await queue.resize(2, async () => {});
  expect(storage.runs.get(two.id).status).toBe('running');
  let confirm!: () => void;
  const resize = queue.resize(1, () => new Promise<void>(resolve => { confirm = resolve; }));
  const last = queue.enqueue('sentry-fix', input('slot-three')).run;
  expect(storage.runs.get(one.id).status).toBe('running');
  expect(storage.runs.get(two.id).status).toBe('running');
  queue.cancel(one.id);
  await queue.reconcile();
  expect(storage.runs.get(last.id).status).toBe('queued');
  confirm();
  await resize;
  expect(storage.runs.get(last.id).status).toBe('queued');
  queue.cancel(two.id);
  await queue.reconcile();
  expect(storage.runs.get(last.id).status).toBe('running');
  await expect(queue.resize(0, async () => {})).rejects.toThrow();
  await expect(queue.resize(65, async () => {})).rejects.toThrow();
});


it('recovers owned directories without an in-memory job, even after a crash during cleanup', async () => {
  const { rehearsal } = await import('./rehearsal.js');
  const { createSampleWorktree } = await import('./worktree.js');
  const { readdirSync } = await import('node:fs');
  await queue.close();
  const repos = join(root, 'workspace/repos');
  const trees = join(root, 'workspace/worktrees');
  for (const path of [repos, trees, join(repos, 'sample-manual')]) mkdirSync(path, { recursive: true });
  for (const key of ['running', 'terminal']) {
    const run = storage.runs.enqueue('sentry-fix', input(key)).run;
    storage.runs.claim(2, ['sentry-fix']);
    await createSampleWorktree(root, run.id);
    if (key === 'terminal') storage.runs.finish(run.id, 'failed');
  }
  storage.close();
  storage = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../db/migrations') });
  queue = createRunQueue({ store: storage.runs, slots: 1, ...rehearsal({
    home: root, agent: vi.fn(), approval: vi.fn(), decision: vi.fn(),
  }) });
  await queue.recover(['sentry-fix']);
  expect(storage.runs.list().map(run => run.status).sort()).toEqual(['failed', 'interrupted']);
  expect(readdirSync(trees)).toEqual([]);
  expect(readdirSync(repos)).toEqual(['sample-manual']);
});


it('interrupts unstarted work at retirement and rechecks the source before each dispatch', async () => {
  const version = { revision: 1, digest: 'a'.repeat(64) };
  const entry = { name: 'daily', path: 'flow-one', id: 'workflow1', version, canStart: () => true };
  queue.attach(client, entry);
  queue.enqueue('sentry-fix', input('first'));
  const pending = queue.enqueue('daily', input('pending'), 0, version).run;
  expect(storage.runs.get(pending.id).status).toBe('queued');
  queue.detach(client, entry);
  expect(storage.runs.get(pending.id).status).toBe('interrupted');
  let permitted = true;
  queue.attach(client, { ...entry, canStart: () => permitted });
  const next = queue.enqueue('daily', input('changed'), 0, version).run;
  permitted = false;
  status = 'success';
  await queue.reconcile();
  await queue.reconcile();
  expect(storage.runs.get(next.id).status).toBe('failed');
  expect(client.webhook).toHaveBeenCalledTimes(1);
});

it('keeps an active lease bound to its exact graph during a version switch', async () => {
  await queue.close();
  queue = createRunQueue({
    slots: 1, store: storage.runs, interval: 60_000,
    authorize: ({ run, request }) => run.version?.revision === 1 && request.nodeId === 'analyst',
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' } }),
    validateCompletion: (run, steps) => run.version?.revision === 1 && steps.at(-1)?.nodeId === 'analyst',
  });
  const entry = { name: 'daily', path: 'flow-one', id: 'workflow1', version: { revision: 1, digest: 'a'.repeat(64) },
    canStart: () => true };
  queue.connect(client, [entry]);
  const first = queue.enqueue('daily', input('v1'), 0, entry.version).run;
  await queue.reconcile();
  queue.detach(client, entry);
  queue.attach(client, { ...entry, id: 'workflow2', version: { revision: 2, digest: 'b'.repeat(64) } });
  expect(() => queue.enqueue('daily', input('wrong'), 0, entry.version)).toThrow();
  await queue.perform({ runId: first.id, nodeId: 'analyst', kind: 'agent', executionId: '1' });
  status = 'success';
  await queue.reconcile();
  expect(storage.runs.get(first.id)).toMatchObject({ status: 'completed', version: entry.version });
  expect(storage.runs.binding(first.id).workflow).toBe('workflow1');
});


it('shares slots between independent versions, preserves priority and drains from four to two', async () => {
  const owners = new Map<string, string>();
  const complete = new Set<string>();
  let sequence = 0;
  const local = {
    ...client,
    webhook: async (path: string) => {
      const executionId = String(++sequence);
      owners.set(executionId, path.slice('webhook/'.length));
      return { executionId };
    },
    request: async (_method: string, path: string) => {
      const id = path.split('/')[1]!;
      return { id, workflowId: owners.get(id), status: complete.has(id) ? 'success' : 'running' };
    },
  };
  const entries = ['one', 'two', 'three', 'four', 'five', 'six'].map((name, i) => ({
    id: 'copy-' + name, name, path: 'copy-' + name, canStart: () => true,
    version: { revision: i + 1, digest: String(i).repeat(64) },
  }));
  await queue.close();
  queue = createRunQueue({
    store: storage.runs, slots: 2, interval: 60_000, authorize: () => true,
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' }, meta: { threadId: run.id } }),
  });
  queue.connect(local, entries);
  const runs = entries.map((entry, i) => queue.enqueue(entry.name, input('shared'), i, entry.version).run);
  const ids = () => queue.occupancy().running.map(r => r.workflowId).sort();
  await queue.reconcile();
  expect(ids()).toEqual(['one', 'two']);
  expect(queue.occupancy().queued.map(r => r.workflowId)).toEqual(['six', 'five', 'four', 'three']);
  await expect(queue.perform({ runId: runs[1]!.id, executionId: '1', nodeId: 'agent', kind: 'agent' })).rejects.toThrow();
  await Promise.all(runs.slice(0, 2).map((run, i) =>
    queue.perform({ runId: run.id, executionId: String(i + 1), kind: 'agent', nodeId: 'agent' })));
  expect(runs.slice(0, 2).map(r => storage.runs.detail(r.id).steps[1]!.threadId)).toEqual([runs[0]!.id, runs[1]!.id]);
  await queue.resize(4, async () => {});
  await queue.reconcile();
  expect(ids()).toEqual(['five', 'one', 'six', 'two']);
  await queue.resize(2, async () => {});
  for (const id of ['1', '2', '3']) {
    complete.add(id);
    await queue.reconcile();
    expect(owners.size).toBe(id === '3' ? 5 : 4);
  }
  await queue.reconcile();
  expect(ids()).toEqual(['five', 'four']);
  expect(queue.occupancy().queued.map(r => r.workflowId)).toEqual(['three']);
  queue.disconnect();
  await queue.close();
  expect(storage.runs.get(runs[2]!.id).status).toBe('interrupted');
  expect(queue.occupancy()).toEqual({ slots: 2, draining: [], running: [], waiting: [], queued: [] });
});

it('does not reserve a slot during cleanup of a cancelled waiter', async () => {
  await queue.close();
  let end!: () => void;
  const gate = new Promise<void>(done => { end = done; });
  queue = createRunQueue({ slots: 1, store: storage.runs, interval: 60_000,
    execute: async () => { throw new Error('Unexpected step'); },
    cleanup: async run => { if (run.event.key === 'cancel') await gate; },
  });
  queue.connect(client, available);
  queue.enqueue('sentry-fix', input('one'));
  const { run } = queue.enqueue('sentry-fix', input('cancel'));
  queue.cancel(run.id);
  try {
    await queue.resize(2, async () => {});
    const { run: other } = queue.enqueue('sentry-fix', input('next'));
    expect(storage.runs.get(other.id).status).toBe('running');
    expect(queue.occupancy().draining).toHaveLength(0);
  } finally { end(); }
});

it('refuses to attach the same agent thread to two different runs', async () => {
  const one = queue.enqueue('sentry-fix', input('one')).run;
  const two = queue.enqueue('sentry-fix', input('two')).run;
  await queue.resize(2, async () => {});
  await queue.reconcile();
  const first = storage.runs.begin(one.id, 'checkout');
  storage.runs.complete(first.id, { threadId: one.id });
  const second = storage.runs.begin(two.id, 'checkout');
  expect(() => storage.runs.complete(second.id, { threadId: one.id })).toThrow('another run');
  storage.runs.complete(second.id, { threadId: two.id });
});

it('binds a reply to one pause, checks branch, and reacquires capacity before resuming', async () => {
  await queue.close();
  const store = storage.runs;
  queue = createRunQueue({
    slots: 1, store, interval: 60_000, authorize: () => true,
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' } }),
  });
  const version = { revision: 3, digest: 'a'.repeat(64) };
  queue.connect(client, [{ name: 'summary', id: 'workflow1', path: 'flow-test', version, canStart: () => true }]);
  const runId = queue.enqueue('summary', input('first'), 0, version).run.id;
  const other = queue.enqueue('summary', input('other'), 0, version).run.id;
  const resumeUrl = 'http://127.0.0.1:4234/webhook-waiting/1?signature=' + '0'.repeat(64);
  const payload = { runId, nodeId: 'response', executionId: '1', kind: 'wait' as const };
  await expect(queue.perform({ ...payload, preview: true })).rejects.toThrow();
  await expect(queue.perform({ ...payload, resumeUrl, preview: true })).rejects.toThrow();
  await queue.perform({ ...payload, resumeUrl });
  const ref = { ...payload, version, stepId: store.activeStep(runId)!.id };
  expect(() => queue.resumeWait(ref, 'reply')).toThrow();
  status = 'waiting';
  await queue.reconcile();
  expect(store.get(other).status).toBe('running');
  expect(() => queue.resume(runId)).toThrow();
  for (const change of [{ executionId: '2' }, { stepId: 'stale' }, { nodeId: 'other' }, { runId: other },
    { version: { ...version, revision: 4 } }]) expect(() => queue.resumeWait({ ...ref, ...change }, 'timeout')).toThrow();
  queue.resumeWait(ref, 'reply');
  expect(() => queue.resumeWait(ref, 'timeout')).toThrow();
  expect(store.get(runId).status).toBe('queued');
  expect(client.resume).not.toHaveBeenCalled();
  status = 'success';
  await queue.reconcile();
  await queue.reconcile();
  expect(client.resume).toHaveBeenCalledExactlyOnceWith('1', resumeUrl, runId, 'reply');
  const compose = { runId, nodeId: 'compose', executionId: '1', kind: 'compose' as const };
  await expect(queue.perform(compose)).rejects.toThrow();
  await expect(queue.perform({ ...compose, response: 'timeout' })).rejects.toThrow();
  await queue.perform({ ...compose, response: 'reply' });
  expect(() => queue.resumeWait(ref, 'reply')).toThrow();
  expect(JSON.stringify(store.detail(runId))).not.toContain('signature');
});

it('rechecks permission when an already approved continuation reaches the front of the queue', async () => {
  await queue.close();
  let revoked = '';
  const store = storage.runs;
  queue = createRunQueue({
    slots: 1, store, interval: 60_000, authorize: () => true,
    canRun: run => run.id !== revoked,
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' } }),
  });
  const version = { revision: 1, digest: 'c'.repeat(64) };
  queue.connect(client, [{ name: 'daily', id: 'workflow1', path: 'flow-test', version, canStart: () => true }]);
  const runId = queue.enqueue('daily', input('waiting'), 0, version).run.id;
  const blocker = queue.enqueue('daily', input('other'), 0, version).run.id;
  await queue.perform({ kind: 'wait', nodeId: 'observe', executionId: '1', runId,
    resumeUrl: 'http://127.0.0.1:4234/webhook-waiting/1?signature=' + '0'.repeat(64) });
  status = 'waiting';
  await queue.reconcile();
  queue.resumeWait({ runId, nodeId: 'observe', executionId: '1', version, stepId: store.activeStep(runId)!.id }, 'reply');
  expect(store.get(runId).status).toBe('queued');
  revoked = runId;
  queue.cancel(blocker);
  await queue.reconcile();
  await queue.reconcile();
  expect(store.get(runId).status).toBe('cancelled');
  expect(client.resume).not.toHaveBeenCalled();
});

it('pauses admissions across a restart, preserves priority, rejects stale changes and counts beyond the page', async () => {
  queue.control({ kind: 'pause', paused: true, revision: 0 });
  expect(() => queue.control({ kind: 'pause', paused: false, revision: 0 })).toThrow();
  const ids = Array.from({ length: 108 }, (_, i) => queue.enqueue('sentry-fix', input('line-' + i)).run.id);
  expect(client.webhook).not.toHaveBeenCalled();
  const initial = queue.overview();
  expect(initial.runs).toHaveLength(100);
  expect(initial.totals.queued).toBe(108);
  expect(initial.runs[0]?.id).toBe(ids[0]);
  const runId = ids[7]!;
  const admitted = vi.fn();
  queue.events.on('changed', admitted);
  queue.control({ kind: 'priority', runId, priority: 8, revision: 0 });
  expect(admitted).not.toHaveBeenCalled();
  expect(() => queue.control({ kind: 'priority', runId, priority: 9, revision: 0 })).toThrow();
  expect(() => queue.control({ kind: 'cancel', runId, revision: 0 })).toThrow();
  expect(queue.overview().runs[0]).toMatchObject({ id: runId, priority: 8, revision: 1 });
  await queue.close();
  storage.close();
  storage = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../db/migrations') });
  queue = createRunQueue({ store: storage.runs, slots: 2, execute: async () => { throw new Error('Unused'); } });
  queue.connect(client, available);
  const reopened = queue.overview();
  expect(reopened.paused).toBe(true);
  expect(reopened.runs[0]?.id).toBe(runId);
  expect(client.webhook).not.toHaveBeenCalled();
  queue.control({ kind: 'pause', paused: false, revision: reopened.revision });
  expect(client.webhook).toHaveBeenCalledTimes(2);
  expect(queue.overview().totals).toMatchObject({ running: 2, queued: 106 });
  expect(storage.runs.get(runId).status).toBe('running');
  expect(() => queue.control({ kind: 'cancel', runId, revision: 1 })).toThrow();
  const started = queue.overview().runs.find(item => item.id === runId)!;
  expect(() => queue.control({ kind: 'priority', runId, priority: 9, revision: started.revision })).toThrow();
  queue.control({ kind: 'pause', paused: true, revision: 2 });
  queue.control({ kind: 'cancel', runId, revision: started.revision });
  expect(() => queue.control({ kind: 'cancel', runId, revision: started.revision })).toThrow();
  expect(queue.overview().draining).toBe(1);
  await vi.waitFor(() => expect(queue.overview().draining).toBe(0));
  expect(queue.overview().totals).toMatchObject({ running: 1, queued: 106 });
  expect(client.webhook).toHaveBeenCalledTimes(2);
  const phases = queue.overview().periods.filter(period => period.runId === runId);
  expect(phases.map(period => period.phase)).toEqual(['queued', 'running']);
  expect(phases[0]?.until).toBe(phases[1]?.since);
  expect(phases[1]?.until).toEqual(expect.any(Number));
});

it('keeps a stop valid during local analysis but invalidates it across a new permission boundary', () => {
  const run = storage.runs.enqueue('summary', input('info'), 0, { revision: 1, digest: '1'.repeat(64) }).run;
  storage.runs.claim(1, ['summary']);
  const revision = storage.runs.detail(run.id).controlRevision;
  const collect = storage.runs.begin(run.id, 'collect', 'source');
  storage.runs.complete(collect.id);
  const agent = storage.runs.begin(run.id, 'agent', 'analyst');
  expect(storage.runs.detail(run.id).controlRevision).toBe(revision);
  storage.runs.complete(agent.id);
  storage.runs.begin(run.id, 'wait', 'wait-for-reply');
  expect(() => queue.control({ kind: 'cancel', runId: run.id, revision })).toThrow('Stale cancellation');
  queue.control({ kind: 'cancel', runId: run.id, revision: storage.runs.detail(run.id).controlRevision });
  expect(storage.runs.get(run.id).status).toBe('cancelled');
});

it('reserves a shared slot until the maintenance thread settles, including simultaneous schedules', async () => {
  const release = queue.reserveMaintenance()!;
  expect(release).toBeTypeOf('function');
  expect(queue.reserveMaintenance()).toBeUndefined();
  const { run } = queue.enqueue('sentry-fix', input('scheduled'));
  expect(queue.overview().draining).toBe(1);
  expect(storage.runs.get(run.id).status).toBe('queued');
  expect(client.webhook).not.toHaveBeenCalled();
  release();
  release();
  expect(queue.overview().draining).toBe(0);
  expect(storage.runs.get(run.id).status).toBe('running');
  expect(queue.reserveMaintenance()).toBeUndefined();
  expect(client.webhook).toHaveBeenCalledTimes(1);
});

it('reuses a communication acknowledgement only within the original authorized pause',async()=>{
  await queue.close();
  const execute=vi.fn(async({run}:{run:{id:string}})=>({result:{runId:run.id,outcome:'next' as const}}));
  let permitted=true;
  queue=createRunQueue({slots:1,store:storage.runs,interval:60000,authorize:()=>true,execute,canRun:()=>permitted});
  const version={revision:1,digest:'f'.repeat(64)};
  queue.connect(client,[{name:'request',id:'workflow1',path:'flow-test',version,canStart:()=>true}]);
  const runId=queue.enqueue('request',input('received'),0,version).run.id;
  const request={kind:'communicate',nodeId:'outgoing',executionId:'1',runId,
    resumeUrl:'http://127.0.0.1:4234/webhook-waiting/1?signature='+'0'.repeat(64)} as const;
  const reply=await queue.perform(request);
  expect(await queue.perform(request)).toEqual(reply);
  status='waiting';
  await queue.reconcile();
  expect(await queue.perform(request)).toEqual(reply);
  for (const patch of [{nodeId:'other'},{executionId:'2'},{resumeUrl:request.resumeUrl.slice(0,-1)+'a'}])
    await expect(queue.perform({...request,...patch})).rejects.toThrow();
  permitted=false;
  await expect(queue.perform(request)).rejects.toThrow();
  expect(execute).toHaveBeenCalledOnce();
  expect(storage.runs.detail(runId).steps).toHaveLength(2);
});

it('keeps a run waiting on a browser step across a restart and resumes the same execution on the new port', async () => {
  await queue.close();
  const store = storage.runs;
  const version = { revision: 2, digest: 'c'.repeat(64) };
  const entry = { name: 'browser-task', id: 'workflow1', path: 'flow-one', version, canStart: () => true };
  const make = (reopen?: (port: number) => string | undefined) => createRunQueue({
    slots: 1, store, interval: 60_000, authorize: () => true, recoverable: run => store.activeStep(run.id)?.kind === 'browser',
    reopen: async (_run, port) => reopen?.(port),
    execute: async ({ run }) => ({ result: { runId: run.id, outcome: 'next' } }),
  });
  queue = make();
  queue.connect(client, [entry]);
  const kept = queue.enqueue('browser-task', input('kept'), 0, version).run.id;
  const lost = queue.enqueue('browser-task', input('lost'), 0, version).run.id;
  const pause = async (runId: string, executionId: string) => {
    await queue.reconcile();
    await queue.perform({ runId, nodeId: 'site', executionId, kind: 'browser',
      resumeUrl: 'http://127.0.0.1:4234/webhook-waiting/' + executionId + '?signature=' + '1'.repeat(64) });
    status = 'waiting';
    await queue.reconcile();
    status = 'running';
  };
  await pause(kept, '1');
  await pause(lost, '2');
  expect([store.get(kept).status, store.get(lost).status]).toEqual(['waiting', 'waiting']);
  queue.detach(client, entry);
  await queue.close();

  const restarted = { ...client, port: 4300 };
  const next = (executionId: string) => 'http://127.0.0.1:4300/webhook-waiting/' + executionId + '?signature=' + '2'.repeat(64);
  queue = make(port => port === 4300 && store.binding(kept).executionId === '1' ? next('1') : undefined);
  await queue.recover(['browser-task']);
  expect(queue.recovering(kept)).toBe(true);
  expect(store.get(kept).status).toBe('waiting');
  vi.clearAllMocks();
  status = 'waiting';
  queue.connect(restarted, [{ ...entry, id: 'workflow9', path: 'flow-two' }]);
  await vi.waitFor(() => expect(store.get(lost).status).toBe('interrupted'));
  expect(client.request).toHaveBeenCalledWith('POST', 'executions/2/stop', {});
  expect(queue.recovering(kept)).toBe(false);
  queue.resume(kept);
  await queue.reconcile();
  expect(client.resume).toHaveBeenCalledExactlyOnceWith('1', next('1'), kept);
  expect(store.binding(kept)).toMatchObject({ executionId: '1', workflow: 'workflow1' });
  status = 'success';
  await queue.reconcile();
  expect(store.get(kept).status).toBe('completed');
});
