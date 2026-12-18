import { expect, it } from 'vitest';
import { connectorRequest, connectorResponse } from '@flow/shared';
import { recordedSentry } from './recordings.js';

it('uses a fixed local recording, supports another synthetic event and resumes from a persisted cursor', async () => {
  const read = recordedSentry();
  const initial = await read(null);
  expect(initial.issues[0]?.shortId).toBe('PAY-241');
  expect((await read(initial.next)).issues).toHaveLength(0);
  const next = await recordedSentry()(initial.next, true);
  expect(next.issues[0]?.shortId).toBe('PAY-242');
  expect((await read(next.next)).issues).toHaveLength(0);
  await expect(read('arbitrary')).rejects.toThrow();
});

it('does not accept URLs, file paths or credentials in connector commands', () => {
  const request = { type: 'readSentry', id: crypto.randomUUID(), after: null, inject: false };
  expect(connectorRequest.safeParse(request).success).toBe(true);
  for (const patch of [{ path: '/tmp' }, { after: '../escape' }, { token: 'value' }, { url: 'https://example.invalid' }]) {
    expect(connectorRequest.safeParse({ ...request, ...patch }).success).toBe(false);
  }
  expect(connectorResponse.safeParse({ type: 'error', id: request.id, details: 'internal' }).success).toBe(false);
});
