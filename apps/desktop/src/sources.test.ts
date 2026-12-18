import { EventEmitter } from 'node:events';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';
import { afterEach, expect, it, vi } from 'vitest';
import { startSources } from './sources';

const fork = vi.hoisted(() => vi.fn());
const power = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork }, powerMonitor: power }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('drops mismatched responses, limits pending requests and cleans up the worker on shutdown', async () => {
  vi.useFakeTimers();
  const workers: Array<EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }> = [];
  fork.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
    workers.push(child);
    return child;
  });
  const sentry = { read: () => null, save: vi.fn() };
  const logs = { log: vi.fn() };
  const publish = vi.fn();
  const source = startSources('/sample', { cursor: () => sentry } as unknown as Storage, logs as unknown as SessionLogger, publish, vi.fn(), vi.fn());
  source.enable('sentry');
  const first = workers[0]!;
  first.emit('message', { type: 'page', id: crypto.randomUUID(), page: { source: 'sentry', issues: [], next: 'sample:241', more: false } });
  expect(first.kill).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(workers[1]!.kill).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(50_000);
  workers[2]!.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(60_000);
  await source.close();
  expect(workers[3]!.kill).toHaveBeenCalledOnce();
  expect(sentry.save).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(power.off).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(workers).toHaveLength(4);
});

it.each(['other:242', 'sample:241', 'sample:242'])('rejects a mismatched, backwards or stalled cursor %s before routing', async next => {
  vi.useFakeTimers();
  const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
  fork.mockReturnValue(worker);
  const cursor = { read: () => 'sample:242', save: vi.fn() };
  const logs = { log: vi.fn() };
  const publish = vi.fn();
  const sources = startSources('/sample', { cursor: () => cursor } as unknown as Storage, logs as unknown as SessionLogger, publish, vi.fn(), vi.fn());
  sources.enable('sentry');
  const { id } = worker.postMessage.mock.calls[0]![0];
  worker.emit('message', { type: 'page', id, page: { next, source: 'sentry', more: false, changes: [{
    object: '241', project: 'billing', actor: 'sentry', revision: 243, at: new Date().toISOString(), payload: { kind: 'issue.regression' },
  }] } });
  await vi.advanceTimersByTimeAsync(0);
  expect(logs.log).toHaveBeenCalledOnce();
  expect(cursor.save).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  await sources.close();
});

it('never admits an issue-created trigger for a frequency sample or a self reply as another author', async () => {
  const { matchesRecording } = await import('./source-receipt');
  const at = new Date().toISOString();
  expect(matchesRecording({ source: 'sentry', after: 'sample:241', example: { source: 'sentry', action: 'frequency' } }, {
    source: 'sentry', next: 'sample:242', more: false, changes: [], issues: [{
      id: '242', shortId: 'PAY-242', level: 'error', status: 'unresolved', project: { slug: 'billing' },
      firstSeen: at, lastSeen: at, title: 'Payment',
    }],
  })).toBe(false);
  const reply = { source: 'gitlab' as const, next: 'sample:242', more: false, issues: [], changes: [{
    actor: 'self', project: 'billing', object: 'mr-17', revision: 242, at, payload: { kind: 'mr.comment' as const, id: 'note-242', text: 'Done' },
  }] };
  expect(matchesRecording({ source: 'gitlab', after: 'sample:241', example: { source: 'gitlab', action: 'reply' } }, reply)).toBe(false);
  expect(matchesRecording({ source: 'gitlab', after: 'sample:241', example: { source: 'gitlab', action: 'ownComment' } }, reply)).toBe(true);
});

it('only restarts the baseline if a sample was queued before sleep', async () => {
  vi.useFakeTimers();
  const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
  fork.mockReturnValue(worker);
  const cursor = { read: () => null, save: vi.fn() };
  const source = startSources('/sample', { cursor: () => cursor } as unknown as Storage,
    { log: vi.fn() } as unknown as SessionLogger, vi.fn(), vi.fn(), vi.fn());
  source.enable('jira');
  const pending = expect(source.sample({ source: 'jira', action: 'done' })).rejects.toThrow();
  for (const signal of ['suspend', 'resume']) power.on.mock.calls.find(([name]) => name === signal)![1]();
  const { id } = worker.postMessage.mock.calls[0]![0];
  worker.emit('message', { type: 'page', id, page: { source: 'jira', next: 'sample:241', more: false, changes: [
    { object: 'PAY-241', payload: { kind: 'issue.status', status: 'Open' } },
    { object: 'PAY-241', payload: { kind: 'issue.comment', id: 'previous', text: 'Previous' } },
    { object: 'billing-open', payload: { kind: 'jql.added', issue: 'PAY-241' } },
  ].map(value => ({ ...value, actor: 'ivan', project: 'billing', at: new Date().toISOString(), revision: 241, baseline: true })) } });
  await vi.advanceTimersByTimeAsync(0);
  await pending;
  expect(worker.postMessage).toHaveBeenCalledTimes(2);
  expect(worker.postMessage.mock.calls[1]![0]).toMatchObject({ after: null, source: 'jira', example: undefined });
  expect(cursor.save).not.toHaveBeenCalled();
  await source.close();
});
