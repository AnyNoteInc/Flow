import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import { agentPool } from '../src/index.js';

// S5-14: a compromised or impersonated agent machine answers with an endless body.
function endless(status = 200) {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 65_536;
      controller.enqueue(new Uint8Array(65_536).fill(0x20));
      if (sent > 64 * 1024 * 1024) controller.close();
    },
  });
  return { response: new Response(body, { status, headers: { 'content-type': 'application/json' } }), sent: () => sent };
}

it('reads no more of an agent machine\'s answer than its limit and still gives the slot back', async () => {
  const host = { id: 'stand-agent', origin: 'http://agent-host:8790', token: 'h'.repeat(48) };
  const calls: string[] = [];
  const streams: ReturnType<typeof endless>[] = [];
  const run = { runId: randomUUID(), executionId: '41' };
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(init?.method + ' ' + path);
    if (path === '/v1/leases' && init?.method === 'POST') {
      return Response.json({ leaseId: randomUUID(), hostId: host.id, slot: 1, ...run, screen: false,
        expiresAt: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const stream = endless();
    streams.push(stream);
    return stream.response;
  };
  const pool = agentPool([host], { log() {} }, { transport, retryMs: 10 });
  expect(await pool.status()).toMatchObject({ hosts: 1, online: 0 });
  await expect(pool.hello()).rejects.toThrow('Answer too large');
  await expect(pool.thread(run, { role: 'analyst', model: 'default', prompt: 'Сводка.', input: '' } as never, AbortSignal.timeout(10_000)))
    .rejects.toThrow();
  expect(calls.filter(call => call.startsWith('DELETE /v1/leases/'))).toHaveLength(1);
  // Each body was dropped after a few chunks, never read to its 64 MiB end.
  expect(streams).toHaveLength(3);
  for (const stream of streams) expect(stream.sent()).toBeLessThan(1024 * 1024);
});
