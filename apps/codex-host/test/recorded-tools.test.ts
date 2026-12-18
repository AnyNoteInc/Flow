import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { HostMessage, McpCall } from '@flow/shared';
import { replayTransport } from '@flow/codex-client';
import { createHost } from '../src/host.js';
import chat from './fixtures/chat.json' with { type: 'json' };

const gateway = vi.hoisted(() => vi.fn<(call: McpCall) => Promise<unknown>>());
vi.mock('@flow/mcp', () => ({ callGateway: (_lease: unknown, call: McpCall) => gateway(call) }));
async function connect() {
  const folder = process.cwd();
  const replies = new Map<string, HostMessage>();
  const host = createHost({
    home: folder, cwd: folder, version: 'sample', workflowFixture: chat,
    transport: (_, tools) => replayTransport(folder, 'sample', chat, tools),
    post(message) {
      if (message.type === 'bindTools') {
        const { id, session, threadId } = message;
        void host.handle({ id, method: 'grantTools', threadId,
          lease: { session, threadId, grantToken: '2'.repeat(64), endpoint: { port: 3000, token: 'a'.repeat(64) } } });
      } else if ('id' in message && message.id) replies.set(message.id, message);
    },
  });
  await host.handle({ method: 'status', id: 'status' });
  const account = replies.get('status')!;
  if (account.type !== 'account') throw new Error();
  return { host, async send(text: string) {
    const id = randomUUID();
    await host.handle({ method: 'send', id, session: account.session, threadId: 'main', text, tools: true });
    return replies.get(id);
  } };
}

it('distinguishes a draft proposal from a completed workflow test and publication review', async () => {
  const { send, host } = await connect();
  const cardId = randomUUID();
  gateway.mockReset().mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ cardId });
  try {
    const reply = await send('Подготовь сводку по billing-api');
    expect(reply).toMatchObject({ type: 'answer', links: [{ kind: 'decision', cardId }] });
    if (reply?.type === 'answer') expect(reply.text).not.toMatch(/отчёт|публикаци/);
    expect(gateway).toHaveBeenCalledTimes(2);
  } finally { await host.close(); }
});

it('retains the thread target when the step after creation fails, without duplicating the draft', async () => {
  const { send, host } = await connect();
  gateway.mockReset().mockImplementation(async ({ name, arguments: input }) => {
    if (name === 'node_search') return { items: [] };
    if (name === 'workflow_create') return { id: (input.graph as { id: string }).id, revision: 1, digest: 'a'.repeat(64) };
    if (name === 'workflow_update') return { cardId: randomUUID() };
    throw new Error('Unavailable');
  });
  try {
    expect(await send('Подготовь сводку по billing-api')).toMatchObject({ type: 'fault', links: [{ kind: 'draft' }] });
    expect(await send('Подготовь сводку по billing-api')).toMatchObject({ type: 'fault', links: [{ kind: 'draft' }] });
    expect(gateway.mock.calls.filter(([call]) => call.name === 'workflow_create')).toHaveLength(1);
    expect(await send('Сделай сводку короче')).toMatchObject({ type: 'answer', links: [{ kind: 'decision' }] });
    expect(gateway.mock.calls.at(-1)?.[0].arguments).toMatchObject({ expected: { revision: 1 } });
  } finally { await host.close(); }
});
