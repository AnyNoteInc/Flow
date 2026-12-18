import { afterEach, expect, it, vi } from 'vitest';
import type { SentryIssue } from '@flow/shared';
import { createSentryPoller, normalizeIssue, sentryClient } from './sentry.js';

const issue: SentryIssue = {
  id: '241', shortId: 'PAY-241', project: { slug: 'billing' }, title: 'Double submit',
  level: 'error', status: 'unresolved', firstSeen: '2026-01-01T02:00:00Z', lastSeen: '2026-01-01T02:10:00Z',
  fingerprint: ['duplicate-charge'],
};
function setup() {
  let cursor: string | null = null;
  const read = vi.fn(async (after: string | null) => ({
    issues: [issue], next: after === null ? 'sample:241' : 'sample:242', more: after === null,
  }));
  const save = vi.fn((previous: string | null, next: string) => { expect(previous).toBe(cursor); cursor = next; });
  const publish = vi.fn(() => 'run');
  const onError = vi.fn();
  const options = { read, cursor: { read: () => cursor, save }, minutes: 1, publish, onError };
  return { ...options, poller: createSentryPoller(options) };
}
afterEach(() => vi.useRealTimers());

it('normalizes all issue states and leaves project and severity filtering to rules', () => {
  const original = normalizeIssue(issue);
  expect(original?.issue?.shortId).toBe('PAY-241');
  expect(normalizeIssue({ ...issue, lastSeen: '2026-12-30T03:00:00Z' })?.key).toBe(original?.key);
  expect(normalizeIssue({ ...issue, fingerprint: ['other'] })?.key).not.toBe(original?.key);
  expect(normalizeIssue({ ...issue, firstSeen: '2025-12-30T12:42:00Z' })?.key).not.toBe(original?.key);
  expect(normalizeIssue({ ...issue, status: 'resolved' }).fingerprint).not.toBe(original.fingerprint);
  expect(normalizeIssue({ ...issue, level: 'warning' }).level).toBe('warning');
  expect(normalizeIssue({ ...issue, project: { slug: 'another' } }).project).toBe('another');
  expect(() => normalizeIssue({ ...issue, id: '../../file' })).toThrow();
});

it('advances only after delivery and coalesces simultaneous polls', async () => {
  const { poller, read, publish, cursor } = setup();
  publish.mockImplementationOnce(() => { throw new Error('Delivery failed'); });
  await expect(poller.poll()).rejects.toThrow('Delivery failed');
  expect(cursor.read()).toBeNull();
  const one = poller.poll();
  expect(poller.poll()).toBe(one);
  expect(await one).toEqual(['run']);
  expect(read.mock.calls.map(args => args[0])).toEqual([null, null, 'sample:241']);
  expect(cursor.read()).toBe('sample:242');
  await poller.close();
});

it('continues after sleep without replaying missed intervals or losing the cursor', async () => {
  vi.useFakeTimers();
  const { poller, read } = setup();
  await poller.resume();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
  poller.suspend();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(read).toHaveBeenCalledTimes(3);
  await poller.resume();
  expect(read).toHaveBeenLastCalledWith('sample:242', false);
  expect(read).toHaveBeenCalledTimes(4);
  await poller.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(4);
});

it('rejects stalled pagination and invalid polling intervals', async () => {
  const stalled = sentryClient(async () => ({ issues: [], next: 'sample:241', more: true }));
  await expect(stalled('sample:241')).rejects.toThrow('Stalled');
  const { poller, ...options } = setup();
  for (const minutes of [-1, 0, 2.5, 6]) expect(() => createSentryPoller({ ...options, minutes })).toThrow();
  await poller.close();
});

it('rejects a malformed cursor before routing or persistence', async () => {
  const { poller, read, publish, cursor } = setup();
  read.mockResolvedValueOnce({ issues: [issue], next: 'outside', more: false });
  await expect(poller.poll()).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  expect(cursor.save).not.toHaveBeenCalled();
  await poller.close();
});


it('runs manual polling even when the preceding background request failed', async () => {
  const { poller, read, onError } = setup();
  read.mockRejectedValueOnce(new Error('offline'));
  const background = poller.resume();
  const manual = poller.poll(true);
  await background;
  await expect(manual).resolves.toEqual(['run']);
  expect(onError).toHaveBeenCalledOnce();
  expect(read).toHaveBeenNthCalledWith(2, null, true);
  await poller.close();
});

it('validates the entire page before emitting any event or committing the cursor', async () => {
  const { poller, read, publish, cursor } = setup();
  read.mockResolvedValueOnce({
    issues: [issue, { ...issue, id: '242', lastSeen: '2025-01-01T00:00:00Z' }], next: 'sample:242', more: false,
  });
  await expect(poller.poll()).rejects.toThrow('timestamps');
  expect(publish).not.toHaveBeenCalled();
  expect(cursor.save).not.toHaveBeenCalled();
  expect(cursor.read()).toBeNull();
  await expect(poller.poll(true)).resolves.toEqual(['run']);
  await poller.close();
});
