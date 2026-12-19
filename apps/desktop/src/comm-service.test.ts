import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { mattermost, mattermostPage } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import type { CommCommand } from '@flow/shared';
import { commService } from './comm-service';

it.each(['revoke','denied','renewed','session','worker','secret','forged','subscription','ahead','premature','closed'])(
  'does not advance or acknowledge an invalid subscription (%s)', async reason => {
    const ingest = vi.fn(() => ['id']);
    let revision = 1;
    const db = { runs: { mode: 'replay' }, comms: () => ({ cursor: () => 2, ingest, access: () => ({ revision, enabled: revision > 0 }) }) } as unknown as Storage;
    let session = 'active';
    const messages: CommCommand[] = [];
    const port = Object.assign(new EventEmitter(), {
      start: vi.fn(), close: vi.fn(), postMessage: (v: CommCommand) => messages.push(v),
    });
    const changed = vi.fn();
    const service = commService(db, { owner: () => 'owner', sessionId: () => session },
      () => ({ port: port as unknown as Electron.MessagePortMain, active: () => reason !== 'worker' }),
      { containsSecret: () => reason === 'secret' } as unknown as Redactor, changed, { reserve: () => undefined, agent: vi.fn() }, { deliver: vi.fn(), lookup: vi.fn() });
    const request = { generation: 0, channel: mattermost.channel };
    const pending = service.handlers['comms.refresh']!(request);
    await expect(service.handlers['comms.refresh']!(request)).rejects.toThrow();
    const { params, id } = messages[0]!;
    if (reason === 'denied') revision = 0;
    if (reason === 'renewed') revision = 2;
    if (reason === 'revoke') service.revoke();
    if (reason === 'closed') service.close();
    if (reason === 'session') session = 'new';
    const page = mattermostPage(2)!;
    if (reason === 'forged') page.posts[0]!.text = 'Подмена';
    const subscription = reason === 'subscription' ? randomUUID() : params.subscription;
    port.emit('message', { data: reason === 'premature' ? { jsonrpc: '2.0', id, result: { subscription, accepted: true } } :
      { jsonrpc: '2.0', method: 'comms.batch', params: { ...params, ...page, subscription,
        after: reason === 'ahead' ? 1 : 2, batch: randomUUID() } } });
    await expect(pending).rejects.toThrow();
    expect(ingest).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(port.close).toHaveBeenCalledOnce();
    expect(messages.some(m => m.method === 'comms.ack')).toBe(false);
  });
