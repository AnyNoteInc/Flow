import { randomBytes,randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, afterEach, vi } from 'vitest';
import { createRedactor } from '@flow/logging';
import { openStorage } from '@flow/db';
import { commService } from './comm-service';
import { telegramPage,telegram } from '@flow/integrations';
import { telegramRecording } from './telegram-session';
import { trainingStorage } from './test-vault';

let home: string;
const user = 'a'.repeat(64);
const host = 'run';
const ready = () => true;
function setup() {
  home = mkdtempSync(join(tmpdir(),'flow-telegram-'));
  for (const dir of ['state','logs','backups']) mkdirSync(join(home,dir));
  return trainingStorage(home);
}
afterEach(() => rmSync(home,{ force:true,recursive:true }));
it('restores a protected test session while the key never enters message data, logs, SQLite, WAL or storage in clear text', async () => {
  const storage = setup(), redactor = createRedactor();
  const encrypted = vi.spyOn(storage,'encryptStringAsync');
  const decrypted = vi.spyOn(storage,'decryptStringAsync');
  const key = randomBytes(32).toString('hex');
  const manager = telegramRecording(home,redactor,storage,() => key);
  await manager.open(user,host,ready,true);
  expect(manager.active(user,host)).toBe(true);
  expect(manager.active('b'.repeat(64),host)).toBe(false);
  manager.close();
  expect(manager.active(user,host)).toBe(false);
  const restart = telegramRecording(home,redactor,storage);
  await restart.open(user,'next',ready);
  expect(restart.active(user,'next')).toBe(true);
  expect(encrypted).toHaveBeenCalledOnce();
  expect(decrypted).toHaveBeenCalledTimes(2);
  const db = await openStorage(home,{ mode:'replay', migrationsFolder: join(import.meta.dirname,'../../../packages/db/migrations') });
  try {
    const store = db.comms(user);
    store.configure({ ...store.access(telegram), enabled: true, allowReply: true });
    for (let after=0;after<=4;after++) store.ingest({ ...telegram,...telegramPage(after)!,after,
      subscription:randomUUID(),batch:randomUUID() });
    const payload = store.list({ generation:1 },ready);
    expect(payload.rows.length).toBe(3);
    const serialized = JSON.stringify([payload,payload.rows.map(row => store.get(row.id))]);
    expect(serialized.includes(key)).toBe(false);
    writeFileSync(join(home,'logs','check.log'),redactor.text('Тест ' + key));
    const names = readdirSync(home,{recursive:true, encoding:'utf8'});
    expect(names.some(s => s.endsWith('runtime.db-wal'))).toBe(true);
    for (const name of names) {
      if (lstatSync(join(home,name)).isFile()) expect(readFileSync(join(home,name)).includes(key)).toBe(false);
    }
    const folder = join(home,'state/telegram');
    const file = join(folder,readdirSync(folder)[0]!);
    expect(Buffer.from(readFileSync(file,'utf8'),'base64').includes(key)).toBe(false);
    writeFileSync(file,'changed');
    expect(restart.active(user,'next')).toBe(false);
    await expect(restart.open(user,'next',ready,true)).rejects.toThrow('Telegram unavailable');
    expect(readFileSync(file,'utf8')).toBe('changed');
  } finally { db.close(); }
});
it('fails closed on unavailable storage and revokes an opening session during sign out', async () => {
  const storage = setup(), redactor = createRedactor();
  const unavailable = telegramRecording(home,redactor,{ ...storage,isAsyncEncryptionAvailable:async () => false });
  await expect(unavailable.open(user,host,ready,true)).rejects.toThrow('Telegram unavailable');
  const manager = telegramRecording(home,redactor,storage);
  const opening = manager.open(user,host,ready,true);
  manager.close();
  await expect(opening).rejects.toThrow();
  expect(readdirSync(join(home,'state'))).toEqual([]);
  await expect(manager.open(user,host,ready)).rejects.toThrow();
  expect(manager.active(user,host)).toBe(false);
});

it('checks availability again on refresh and notifies just once when the active store stops working', async () => {
  const storage = setup();
  const manager = telegramRecording(home,createRedactor(),storage);
  const lost = vi.fn();
  manager.onFailure(lost);
  await manager.open(user,host,ready,true);
  storage.isAsyncEncryptionAvailable = async () => false;
  await expect(manager.open(user,host,ready)).rejects.toThrow();
  await expect(manager.open(user,host,ready)).rejects.toThrow();
  expect(manager.active(user,host)).toBe(false);
  expect(lost).toHaveBeenCalledOnce();
});

it('separates two test profiles and rejects swapping their encrypted records', async () => {
  const storage = setup();
  const folder = join(home,'state','telegram');
  const manager = telegramRecording(home,createRedactor(),storage);
  await manager.open(user,host,ready,true);
  const first = readdirSync(folder)[0]!;
  const other = 'b'.repeat(64);
  await manager.open(other,'other',ready,true);
  expect(manager.active(user,host)).toBe(false);
  expect(manager.active(other,'other')).toBe(true);
  const second = readdirSync(folder).find(name => name !== first)!;
  manager.close();
  writeFileSync(join(folder,first),readFileSync(join(folder,second)));
  await expect(manager.open(user,host,ready)).rejects.toThrow('Telegram unavailable');
  expect(manager.active(user,host)).toBe(false);
});

it('cancels the first enable while waiting for secure storage even with revision zero', async () => {
  const storage = setup();
  const redactor = createRedactor();
  let allow!: (available: boolean) => void;
  storage.isAsyncEncryptionAvailable = () => new Promise<boolean>(resolve => { allow = resolve; });
  const manager = telegramRecording(home,redactor,storage);
  const db = await openStorage(home,{mode:'replay',migrationsFolder: join(import.meta.dirname,'../../../packages/db/migrations')});
  const service = commService(db,{ owner: () => user, sessionId: () => host },() => { throw new Error(); },
    redactor, vi.fn(), { reserve: () => undefined, agent: async () => { throw new Error(); } },
    { deliver: () => 'failed', lookup: () => 'unknown' },manager);
  try {
    const configure = service.handlers['comms.configure']!;
    const access = db.comms(user).access(telegram);
    const enabling = configure({ generation: 1, access: { ...access, enabled:true,allowReply:true } });
    await configure({ generation: 1, access });
    allow(true);
    await expect(enabling).rejects.toThrow();
    expect(manager.active(user,host)).toBe(false);
    expect(db.comms(user).access(telegram)).toEqual(access);
  } finally { await service.close(); db.close(); }
});

it('commits a read-only restriction and revokes pending work even when the store cannot be unlocked', async () => {
  const storage = setup(), redactor = createRedactor();
  const manager = telegramRecording(home,redactor,storage);
  const db = await openStorage(home,{mode:'replay',migrationsFolder: join(import.meta.dirname,'../../../packages/db/migrations')});
  const deliver = vi.fn(() => 'failed' as const);
  const service = commService(db,{ owner: () => user,sessionId: () => host },() => { throw new Error('Offline'); },
    redactor,vi.fn(),{ reserve:()=>undefined,agent:vi.fn() },{ deliver,lookup:()=> 'unknown',
      limits:{ account:{max:1,windowMs:100},chat:{max:1,windowMs:200} } },manager);
  try {
    const store = db.comms(user);
    const configure = service.handlers['comms.configure']!;
    await configure({ generation:1,access:{ ...store.access(telegram),enabled:true,allowReply:true } });
    for (let after=0;after<=2;after++) store.ingest({ ...telegram,...telegramPage(after)!,after,
      subscription:randomUUID(),batch:randomUUID() });
    const item = store.nextAnalysis(ready)!;
    store.analyzed(item,{ group:'draft',draft:'Уточню.',reason:'Вопрос о сроках',urgent:false });
    const {id,version,digest} = store.get(item.id);
    const decision = {id,version,digest,decision:'approve'} as const;
    store.decide(decision,ready,1000,{account:{max:1,windowMs:100},chat:{max:1,windowMs:200}});
    expect(store.outbox.pending()).toHaveLength(1);
    storage.isAsyncEncryptionAvailable = async () => false;
    await configure({ generation:1,access:{ ...store.access(telegram),allowReply:false } });
    expect(store.access(telegram)).toMatchObject({enabled:true,allowReply:false,revision:2});
    expect(store.outbox.pending()).toEqual([]);
    storage.isAsyncEncryptionAvailable = async () => true;
    await vi.waitFor(async () => { service.resume(); expect(manager.active(user,host)).toBe(true); });
    expect(store.get(id).status).toBe('review');
    expect(() => store.decide(decision,ready)).toThrow();
    expect(deliver).not.toHaveBeenCalled();
  } finally { await service.close(); db.close(); }
});
