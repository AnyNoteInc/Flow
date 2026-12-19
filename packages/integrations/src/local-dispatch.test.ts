import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { mattermostPage } from './mattermost.js';
import { localDispatch } from './local-dispatch.js';

it('keeps one opaque provider receipt through restart and treats corruption as uncertain', () => {
  const home = mkdtempSync(join(tmpdir(),'flow-receipts-'));
  const root = join(home,'state','comm-receipts');
  try {
    mkdirSync(join(home,'state'));
    const job = { operation: randomUUID(), target: mattermostPage(2)!.posts[0]!.target, text: 'Личное сообщение', digest: 'c'.repeat(64) };
    const transport = localDispatch(home, () => 1000);
    expect(transport.lookup(job)).toBe('unknown');
    const ack = transport.deliver(job);
    expect(ack).toMatchObject({ operation: job.operation, target: job.target, at: 1000 });
    expect(localDispatch(home).lookup(job)).toEqual(ack);
    expect(localDispatch(home).deliver(job)).toEqual(ack);
    expect(localDispatch(home).lookup({ ...job, text: 'Правка' })).toBe('unknown');
    expect(transport.deliver({ ...job, target: { ...job.target, connection: 'unknown' } })).toBe('failed');
    expect(readdirSync(root)).toHaveLength(1);
    const path = join(root,job.operation + '.json');
    expect(readFileSync(path,'utf8')).not.toContain(job.text);
    const record = JSON.parse(readFileSync(path,'utf8'));
    writeFileSync(path, JSON.stringify({ ...record, at: 2000 }));
    expect(transport.lookup(job)).toBe('unknown');
    writeFileSync(path,'{');
    expect(transport.lookup(job)).toBe('unknown');
    expect(transport.deliver(job)).toBe('unknown');
    expect(readFileSync(path,'utf8')).toEqual('{');
  } finally { rmSync(home,{ recursive: true, force: true }); }
});

it('refuses a replaced simulator folder or receipt and never writes into their targets', () => {
  const home = mkdtempSync(join(tmpdir(),'flow-receipts-'));
  const foreign = join(home,'other');
  const root = join(home,'state','comm-receipts');
  try {
    mkdirSync(join(home,'state'));
    mkdirSync(foreign);
    const job = { operation: randomUUID(), target: mattermostPage(2)!.posts[0]!.target, text: 'Вопрос', digest: 'b'.repeat(64) };
    const transport = localDispatch(home);
    symlinkSync(foreign,root,'junction');
    expect(transport.deliver(job)).toBe('unknown');
    expect(readdirSync(foreign)).toHaveLength(0);
    rmSync(root);
    mkdirSync(root);
    symlinkSync(foreign,join(root,job.operation + '.json'),'junction');
    expect(transport.deliver(job)).toBe('unknown');
    expect(transport.lookup(job)).toBe('unknown');
  } finally { rmSync(home,{ recursive: true, force: true }); }
});
