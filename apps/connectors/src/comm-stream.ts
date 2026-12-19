import { randomUUID } from 'node:crypto';
import { commPage } from '@flow/integrations';
import { commCommand, commUpdate, type CommBatch } from '@flow/shared';

export interface CommPort {
  postMessage(value: unknown): void;
  on(name: 'message', callback: (event: { data: unknown }) => void): void;
  close(): void;
  start(): void;
}

export function streamMessages(port: CommPort) {
  let pending: CommBatch | undefined;
  let subscription: string | undefined;
  port.on('message', ({ data }) => {
    try {
      const { method, params, id } = commCommand.parse(data);
      const key = { subscription: params.subscription, channel: params.channel, connection: params.connection };
      if (subscription && subscription !== params.subscription) throw new Error('Wrong stream');
      if (method === 'comms.close') { port.close(); return; }
      if (method === 'comms.subscribe') {
        if (subscription) throw new Error('Already subscribed');
        subscription = params.subscription;
      } else if (!pending || pending.batch !== params.batch || pending.next !== params.next ||
        pending.connection !== key.connection || pending.channel !== key.channel) throw new Error('Unexpected ack');
      const after = method === 'comms.subscribe' ? params.after : params.next;
      const page = commPage(params.channel, params.connection, after);
      pending = page && { ...page, ...key, after, batch: randomUUID() };
      port.postMessage(commUpdate.parse(pending ? { jsonrpc: '2.0', method: 'comms.batch', params: pending } :
        { jsonrpc: '2.0', id, result: { subscription, accepted: true } }));
    } catch { port.close(); }
  });
  port.start();
}
