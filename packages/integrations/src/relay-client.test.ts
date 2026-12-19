import { expect, it, vi } from 'vitest';
import { relayRequest } from './relay-client.js';

const id = crypto.randomUUID();
const base = { id, endpoint: 'http://127.0.0.1:8787/', consumer: 'team-core', token: 't'.repeat(40) };
const pull = { ...base, type: 'relay.pull' as const, after: 3, limit: 50, waitSeconds: 20 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

it('pulls with the bearer token and validates the page', async () => {
  const transport = vi.fn<typeof fetch>(async () => json({ events: [], next: 3, more: false }));
  expect(await relayRequest(pull, transport)).toEqual({ type: 'relay.page', id, page: { events: [], next: 3, more: false } });
  const [url, init] = transport.mock.calls[0]!;
  expect(String(url)).toBe('http://127.0.0.1:8787/v1/pull');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + 't'.repeat(40) } });
  expect(JSON.parse(String(init!.body))).toEqual({ protocol: 1, consumer: 'team-core', after: 3, limit: 50, waitSeconds: 20 });
});

it('maps failures to reasons without echoing secrets or bodies', async () => {
  const cases: [Response | Error, string][] = [
    [json({}, 401), 'unauthorized'], [json({}, 409), 'cursor'], [json({}, 429), 'busy'], [json({}, 502), 'unreachable'],
    [json({ events: [{ sequence: 1 }], next: 1, more: false }), 'invalid'], [new Error('ECONNREFUSED ' + 't'.repeat(40)), 'unreachable'],
  ];
  for (const [answer, expected] of cases) {
    const result = await relayRequest(pull, async () => { if (answer instanceof Error) throw answer; return answer; });
    expect(result).toEqual({ type: 'relay.error', id, reason: expected });
  }
});

it('acknowledges forward and rejects malformed requests before any network call', async () => {
  const transport = vi.fn(async () => json({ protocol: 1, acked: 7 }));
  expect(await relayRequest({ ...base, type: 'relay.ack', through: 7 }, transport)).toEqual({ type: 'relay.acked', id, acked: 7 });
  await expect(relayRequest({ ...pull, endpoint: 'http://relay.example/' }, transport)).rejects.toThrow();
  expect(transport).toHaveBeenCalledOnce();
});

it('refuses an oversized page whether or not its length is declared', async () => {
  const declared = new Response('{}', { headers: { 'content-length': String(64 * 1024 * 1024) } });
  expect(await relayRequest(pull, async () => declared)).toEqual({ type: 'relay.error', id, reason: 'invalid' });
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(controller) {
    sent++;
    controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
  } });
  expect(await relayRequest(pull, async () => new Response(endless))).toEqual({ type: 'relay.error', id, reason: 'invalid' });
  expect(sent).toBeLessThan(12);
});
