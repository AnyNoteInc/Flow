import { expect, it, vi } from 'vitest';
import { serverSnapshot } from '@flow/shared';
import { ToolRefusal } from './authority.js';
import { upstreamClient } from './upstream.js';

const server = serverSnapshot.parse({ name: 'docs', origin: { kind: 'user' }, transport: 'https', target: 'https://search.invalid/mcp',
  args: [], environment: [], scripts: [], requested: ['search'], disabled: [], roles: [], workflows: [], projects: [], ask: [] });
const input = { server, allow: ['search'], action: { name: 'search', arguments: { query: 'PAY' } } };

it('requires a one-use authorization at dispatch and drops late peer replies', async () => {
  const frames: { id: string; type: string }[] = [];
  const peer = upstreamClient(frame => frames.push(frame as typeof frames[number]));
  const check = vi.fn();
  const fake = (id: string) => peer.receive({ id, type: 'upstream', answer: { type: 'result', data: { ok: true } } });
  const early = peer.request(input, new AbortController().signal, check);
  fake(frames[0]!.id);
  await expect(early).rejects.toThrow();
  const sent = peer.request(input, new AbortController().signal, check);
  const { id } = frames.at(-1)!;
  peer.receive({ type: 'confirm', id });
  peer.receive({ type: 'confirm', id });
  expect(check).toHaveBeenCalledOnce();
  fake(id);
  await expect(sent).resolves.toEqual({ type: 'result', data: { ok: true } });
  const denied = peer.request(input, new AbortController().signal, () => { throw new ToolRefusal('cancelled'); });
  const late = frames.at(-1)!.id;
  peer.receive({ type: 'confirm', id: late });
  expect(frames.at(-1)?.type).toBe('abort');
  fake(late);
  await expect(denied).rejects.toMatchObject({ reason: 'cancelled' });
  const interrupted = peer.request(input, new AbortController().signal, check);
  peer.close();
  await expect(interrupted).rejects.toThrow();
  await expect(peer.request(input, new AbortController().signal, check)).rejects.toThrow();
});
