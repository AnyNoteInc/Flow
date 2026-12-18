import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { gatewayRequests } from '../src/requests.js';

it('never resolves a repeated ticket in another thread with an expired response', async () => {
  vi.useFakeTimers();
  const ids: string[] = [];
  const requests = gatewayRequests(id => ids.push(id));
  const ticket = randomUUID();
  const frame = () => ({ session: randomUUID(), threadId: randomUUID(), grantToken: 'c'.repeat(64), ticket });
  try {
    const first = requests.forward(frame());
    await vi.advanceTimersByTimeAsync(90_001);
    expect(await first).toEqual({ ticket, type: 'refused' });
    const next = requests.forward(frame());
    requests.receive({ correlation: ids[0], answer: { ticket, type: 'output', data: { value: 1 } } });
    requests.receive({ correlation: ids[1], answer: { ticket, type: 'output', data: { value: 2 } } });
    expect(await next).toMatchObject({ data: { value: 2 } });
  } finally { requests.close(); vi.useRealTimers(); }
});
