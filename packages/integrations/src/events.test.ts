import { afterEach, expect, it, vi } from 'vitest';
import type { RoutedEvent, SourceChange } from '@flow/shared';
import { RetryLater } from './batches.js';
import { sourcePoller } from './events.js';

const record = (i: number): SourceChange => ({
  project: 'billing', object: 'PAY-' + i, actor: 'ivan', revision: i,
  at: '2026-12-18T12:03:00Z', payload: { kind: 'issue.status', status: 'Done' },
});
const page = (n: number, changes: SourceChange[], more = false) => ({
  source: 'jira' as const, more, next: 'batch:' + n, changes,
});
function setup() {
  let cursor: string | null = null;
  const save = vi.fn((expected: string | null, value: string) => { expect(expected).toBe(cursor); cursor = value; });
  const read = vi.fn<(source: string, after: string | null) => Promise<unknown>>(async () => page(1, [record(1)]));
  const delivered = new Set<string>();
  const publish = vi.fn(async (event: RoutedEvent): Promise<string | undefined> => {
    delivered.add(event.key);
    return event.key;
  });
  const validate = vi.fn<(event: RoutedEvent) => void>();
  const onError = vi.fn();
  const poller = sourcePoller({ source: 'jira', read, cursor: { read: () => cursor, save },
    publish, validate, minutes: 1, onError });
  return { poller, delivered, publish, validate, read, save, onError };
}
afterEach(() => vi.useRealTimers());

it('serves a hundred objects and simultaneous consumers with one fetch and no per-watch reads', async () => {
  const { read, poller, delivered, save } = setup();
  read.mockResolvedValue(page(1, Array.from({ length: 100 }, (_, i) => record(i + 1))));
  const requests = Array.from({ length: 100 }, () => poller.poll());
  expect(new Set(requests).size).toBe(1);
  const results = await Promise.all(requests);
  expect(results[0]).toHaveLength(100);
  expect(read).toHaveBeenCalledOnce();
  expect(delivered.size).toBe(100);
  expect(save).toHaveBeenCalledOnce();
  await poller.close();
});

it('retries only the uncommitted page and emits the same identities if delivery stopped halfway', async () => {
  const { read, poller, publish, delivered, save } = setup();
  read.mockImplementation(async (_, after) => after ? page(2, [record(2), record(3)]) : page(1, [record(1)], true));
  publish.mockImplementation(async event => {
    if (event.externalId === 'PAY-3' && publish.mock.calls.length === 3) return undefined;
    delivered.add(event.key);
    return event.key;
  });
  await expect(poller.poll()).rejects.toThrow('acknowledgement');
  expect(save).toHaveBeenCalledOnce();
  await poller.poll();
  expect(read.mock.calls.map(([, after]) => after)).toEqual([null, 'batch:1', 'batch:1']);
  expect(delivered.size).toBe(3);
  expect(save).toHaveBeenLastCalledWith('batch:1', 'batch:2');
  await poller.close();
});

it('checks every object, source and safety rule before starting delivery', async () => {
  const { read, poller, publish, validate, save } = setup();
  const valid = page(1, [record(1), record(2)]);
  for (const invalid of [{ ...valid, source: 'gitlab' }, { ...valid, changes: [record(1), {}] },
    page(1, [record(1), { ...record(2), baseline: true, payload: { kind: 'issue.field', field: 'password', value: 'Synthetic' } }]),
    page(1, [record(1), { ...record(2), payload: { kind: 'mr.review', status: 'merged' } }])]) {
    read.mockResolvedValueOnce(invalid);
    await expect(poller.poll()).rejects.toThrow();
  }
  read.mockResolvedValueOnce(valid);
  validate.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('Forbidden'); });
  await expect(poller.poll()).rejects.toThrow('Forbidden');
  expect(publish).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await poller.close();
});

it('groups retries, respects a server cooldown across suspend and discards late pre-sleep pages', async () => {
  vi.useFakeTimers();
  const { read, poller, onError, save } = setup();
  read.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new RetryLater(90));
  await poller.resume();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onError).toHaveBeenCalledTimes(2);
  poller.suspend();
  await vi.advanceTimersByTimeAsync(60_000);
  await poller.resume();
  await expect(poller.poll({ source: 'jira', action: 'done' })).rejects.toBeInstanceOf(RetryLater);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(30_000);
  const pending = poller.poll();
  poller.suspend();
  await pending;
  expect(save).not.toHaveBeenCalled();
  await poller.resume();
  expect(save).toHaveBeenCalledWith(null, 'batch:1');
  expect(read).toHaveBeenCalledTimes(4);
  await poller.close();
});

it.each([false, true])('keeps late rate limits across sleep when the source replies after wake = %s', async delayed => {
  vi.useFakeTimers();
  const { poller, read, save } = setup();
  let reject!: (error: Error) => void;
  read.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const before = poller.resume();
  poller.suspend();
  const resumed = delayed && poller.resume();
  reject(new RetryLater(90));
  await before;
  if (delayed) await resumed;
  else await poller.resume();
  await vi.advanceTimersByTimeAsync(89_999);
  await expect(poller.poll()).rejects.toBeInstanceOf(RetryLater);
  expect(read).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await poller.poll();
  expect(read).toHaveBeenCalledTimes(2);
  await poller.close();
});
