import { expect, it, vi } from 'vitest';
import { replayTransport } from '@flow/codex-client';
import { createHost } from '../src/host.js';
import fixture from './fixtures/chat.json' with { type: 'json' };

it('validates requests, replies in a replay thread and never opens a live account', async () => {
  const post = vi.fn();
  const home = process.cwd();
  const host = createHost({ home, cwd: home, version: 'test', post,
    transport: () => replayTransport(home, 'test', fixture) });
  await host.handle({ id: 'bad', method: 'send', threadId: 't', text: 'x', untrusted: true });
  expect(post).not.toHaveBeenCalled();
  await host.handle({ id: 's', method: 'status' });
  expect(post).toHaveBeenCalledWith({ id: 's', type: 'account', method: 'chatgpt', pending: false });
  await host.handle({ id: 'q', method: 'send', threadId: 't', text: 'Проверка связи' });
  expect(post).toHaveBeenCalledWith({ id: 'q', type: 'answer', text: fixture.turns[0]?.answer });
  await host.handle({ id: 'out', method: 'logout' });
  await host.handle({ id: 'q2', method: 'send', threadId: 't', text: 'Проверка связи' });
  expect(post).toHaveBeenCalledWith({ id: 'q2', type: 'fault', code: 'unauthorized' });
  await host.close();
});

it('replaces a disconnected app-server and reports the new status', async () => {
  const post = vi.fn();
  const home = process.cwd();
  let crash!: () => void;
  const transport = vi.fn(() => {
    const fake = replayTransport(home, 'test', fixture);
    const start = fake.start;
    fake.start = (listener, closed) => { crash = closed; start(listener, closed) };
    return fake;
  });
  const host = createHost({ home, cwd: home, version: 'test', post, transport, restartDelay: 1 });
  await host.handle({ id: 's', method: 'status' });
  crash();
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'restarted' }));
  expect(transport).toHaveBeenCalledTimes(2);
  await host.close();
});

it('limits a smoke check to the approved synthetic message', async () => {
  const post = vi.fn();
  const home = process.cwd();
  const host = createHost({ home, cwd: home, version: 'test', post, smoke: true,
    transport: () => replayTransport(home, 'test', fixture) });
  await host.handle({ id: 'q', method: 'send', threadId: 't', text: 'Arbitrary text' });
  expect(post).toHaveBeenCalledWith({ id: 'q', type: 'fault', code: 'unauthorized' });
  await host.close();
});
