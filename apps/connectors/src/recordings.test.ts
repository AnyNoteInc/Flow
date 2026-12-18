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
  const request = { type: 'read', source: 'sentry', id: crypto.randomUUID(), after: null };
  expect(connectorRequest.safeParse(request).success).toBe(true);
  for (const patch of [{ path: '/tmp' }, { after: '../escape' }, { token: 'value' }, { url: 'https://example.invalid' }]) {
    expect(connectorRequest.safeParse({ ...request, ...patch }).success).toBe(false);
  }
  expect(connectorResponse.safeParse({ type: 'error', id: request.id, details: 'internal' }).success).toBe(false);
});

it('projects the baseline and all recorded transitions without accepting arbitrary source text', async () => {
  const { recordedChanges } = await import('./changes.js');
  const { normalizeChange } = await import('@flow/integrations');
  const { sourceExample } = await import('@flow/shared');
  const read = recordedChanges();
  for (const schema of sourceExample.options) {
    const source = schema.shape.source.value;
    const req = { source, after: null, type: 'read' as const, id: crypto.randomUUID() };
    const first = await read(req);
    expect(first.changes.every(item => item.baseline)).toBe(true);
    const idle = await read({ ...req, after: first.next });
    expect(idle.changes).toEqual([]);
    for (const action of schema.shape.action.options) {
      const input = connectorRequest.parse({ ...req, after: first.next, example: { source, action } });
      const page = await read(input);
      expect(page).toEqual(await recordedChanges()(input));
      expect(page.changes.length + page.issues.length).toBe(1);
      for (const item of page.changes) {
        const event = normalizeChange(source, item);
        expect(event.change?.baseline).toBe(false);
        expect(event.change?.actor === 'self').toBe(action === 'ownComment');
      }
      expect(connectorRequest.safeParse({ ...input, example: { source, action, text: 'edited' } }).success).toBe(false);
    }
  }
});
