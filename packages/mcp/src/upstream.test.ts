import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UpstreamAnswer, UpstreamRequest } from '@flow/shared';
import { ToolRefusal } from './authority.js';
import { upstreamClient } from './upstream.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const connection = 'a'.repeat(64);
const call: UpstreamRequest = { kind: 'call', connection, name: 'getIssue', arguments: { key: 'PAY-241' }, timeout: 1000 };
const result: UpstreamAnswer = { type: 'result', data: { content: [] } };
type Frame = { type: string; id: string };
function setup(events = {}) {
  const frames: Frame[] = [];
  const client = upstreamClient(frame => { frames.push(frame as Frame); }, events);
  const { signal } = new AbortController();
  return { frames, client, signal, id: () => frames[0]!.id, answer: (value: UpstreamAnswer) => client.receive({ type: 'upstream', id: frames[0]!.id, answer: value }) };
}

it('checks a call right before it leaves and takes no result without that', async () => {
  const { client, frames, signal, id, answer } = setup();
  const check = vi.fn();
  const pending = client.request(call, { signal, check });
  expect(frames).toEqual([{ type: 'upstream', id: id(), request: call }]);
  expect(check).not.toHaveBeenCalled();
  client.receive({ type: 'confirm', id: id() });
  client.receive({ type: 'confirm', id: id() });
  expect(check).toHaveBeenCalledOnce();
  expect(frames.map(item => item.type)).toEqual(['upstream', 'confirmed']);
  answer(result);
  expect(await pending).toEqual(result);
  const early = setup();
  const second = early.client.request(call, { signal });
  early.answer(result);
  expect(await second).toEqual({ type: 'failed', reason: 'protocol' });
});

it('refuses a call the core no longer allows', async () => {
  const { client, frames, signal, id } = setup();
  const pending = client.request(call, { signal, check() { throw new ToolRefusal('denied'); } });
  const refused = expect(pending).rejects.toMatchObject({ reason: 'denied' });
  client.receive({ type: 'confirm', id: id() });
  await refused;
  expect(frames.map(item => item.type)).toEqual(['upstream', 'abort']);
  const controller = new AbortController();
  const stopped = setup();
  const cancelled = expect(stopped.client.request(call, { signal: controller.signal })).rejects.toBeInstanceOf(ToolRefusal);
  controller.abort();
  await cancelled;
  expect(stopped.frames.at(-1)).toMatchObject({ type: 'abort' });
});

it('answers for a gateway that hangs, stops or takes no more', async () => {
  const { client, signal, id } = setup();
  const hung = client.request(call, { signal });
  client.receive({ type: 'confirm', id: id() });
  await vi.advanceTimersByTimeAsync(7000);
  expect(await hung).toEqual({ type: 'failed', reason: 'timeout', dispatched: true });
  const from = (index: number) => ({ ...call, connection: String(index % 10).repeat(64) });
  // One server that never answers leaves room for the others.
  const many = Array.from({ length: 16 }, () => client.request(from(0), { signal }));
  expect(await client.request(from(0), { signal })).toEqual({ type: 'failed', reason: 'busy' });
  many.push(...Array.from({ length: 48 }, (_, index) => client.request(from(1 + index % 3), { signal })));
  expect(await client.request(call, { signal })).toEqual({ type: 'failed', reason: 'busy' });
  client.close();
  expect(await Promise.all(many)).toEqual(many.map(() => ({ type: 'failed', reason: 'gateway' })));
  expect(await client.request(call, { signal })).toEqual({ type: 'failed', reason: 'gateway' });
  const gone = upstreamClient(() => { throw new Error('Exited'); });
  expect(await gone.request(call, { signal })).toEqual({ type: 'failed', reason: 'gateway' });
});

it('passes a page to the browser and news of a connection to the registry', async () => {
  const changed = vi.fn(), session = vi.fn(), browser = vi.fn(() => Promise.resolve());
  const { client, signal, id, answer } = setup({ changed, session });
  const request: UpstreamRequest = { kind: 'signIn', connection, url: 'https://docs.example.com/mcp', timeout: 1000 };
  const pending = client.request(request, { signal, browser });
  client.receive({ type: 'browser', id: id(), url: 'https://login.example.com/' });
  await Promise.resolve();
  expect(browser).toHaveBeenCalledWith('https://login.example.com/');
  answer({ type: 'signedIn', session: '{}' });
  expect(await pending).toMatchObject({ type: 'signedIn' });
  client.receive({ type: 'changed', connection });
  client.receive({ type: 'session', connection, session: '{}' });
  expect(changed).toHaveBeenCalledWith(connection);
  expect(session).toHaveBeenCalledWith(connection, '{}');
  expect(client.receive({ type: 'ready' })).toBe(false);
  const failing = setup();
  const none = failing.client.request(request, { signal, browser: () => Promise.reject(new Error('No browser')) });
  failing.client.receive({ type: 'browser', id: failing.id(), url: 'https://login.example.com/' });
  expect(await none).toEqual({ type: 'failed', reason: 'browser' });
});
