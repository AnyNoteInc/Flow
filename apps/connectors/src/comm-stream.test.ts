import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { mattermost } from '@flow/integrations';
import type { CommBatch } from '@flow/shared';
import { streamMessages } from './comm-stream.js';

it('sends just one batch until an exact ack and closes the port on replay', () => {
  const batches: CommBatch[] = [];
  const port = Object.assign(new EventEmitter(), {
    start: vi.fn(), close: vi.fn(), postMessage: (value: { params: CommBatch }) => { batches.push(value.params); },
  });
  const send = (method: string, params: object) =>
    port.emit('message', { data: { id: randomUUID(), method, params, jsonrpc: '2.0' } });
  streamMessages(port);
  const link = { ...mattermost, subscription: randomUUID() };
  send('comms.subscribe', { ...link, after: 0 });
  expect(batches).toHaveLength(1);
  const { batch, next } = batches[0]!;
  send('comms.ack', { ...link, batch, next });
  expect(batches[1]!.after).toBe(next);
  send('comms.ack', { ...link, batch, next });
  expect(port.close).toHaveBeenCalledOnce();
  expect(batches).toHaveLength(2);
});
