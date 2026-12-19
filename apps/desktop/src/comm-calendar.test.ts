import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it,expect,beforeEach,afterEach } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { telegram, telegramPage } from '@flow/integrations';
import { defaultCommRules, type CommTarget } from '@flow/shared';
import { manualByRule } from './comm-answers';
import { commCalendar } from './comm-calendar';

let home: string, db: Storage;
const owner = 'a'.repeat(64);
const now = Date.UTC(2026,3,23,9);
const visible = (target: CommTarget) => target.channel === 'telegram' && target.chat !== '9103';
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(),'flow-comm-timer-'));
  for (const dir of ['state','logs','backups']) mkdirSync(join(home,dir));
  db = await openStorage(home,{mode:'replay',migrationsFolder:join(import.meta.dirname,'../../../packages/db/migrations')});
  const store = db.comms(owner);
  store.configure({...store.access(telegram),enabled:true,allowReply:true});
  for (let after=0;after<=4;after++) store.ingest({...telegram,...telegramPage(after)!,after,
    subscription:randomUUID(),batch:randomUUID()});
});
afterEach(()=>{ db.close(); rmSync(home,{recursive:true,force:true}); });

it('runs one 18:00 digest across missed days, filtered both on wake and on read', () => {
  const store = db.comms(owner), calendar = commCalendar(store,visible);
  const rules = {...defaultCommRules,daily:true};
  calendar.update(rules,now);
  expect(()=>calendar.update(rules,now)).toThrow();
  const deadline = Date.UTC(2026,3,23,15);
  expect(calendar.read().next).toBe(deadline);
  expect(calendar.tick(deadline-1).changed).toBe(false);
  expect(calendar.tick(deadline,false)).toEqual({changed:false,due:[],next:undefined});
  const woke = Date.UTC(2026,3,26,16);
  expect(calendar.tick(woke)).toEqual({changed:true,due:[],next:Date.UTC(2026,3,27,15)});
  expect(calendar.tick(woke).changed).toBe(false);
  expect(calendar.read().digest?.rows).toHaveLength(2);
  expect(commCalendar(store,()=>false).read().digest).toBeUndefined();
  expect(commCalendar(db.comms('b'.repeat(64)),visible).read().digest).toBeUndefined();
  expect(store.policy.latest()?.refs).not.toContain('релиз');
  store.configure({...store.access(telegram),enabled:false,allowReply:false});
  expect(calendar.read().digest).toBeUndefined();
  calendar.update({...calendar.read().rules,timeZone:'Europe/Berlin'},woke);
  expect(calendar.read().next).toBe(Date.UTC(2026,3,27,16));
  calendar.update({...calendar.read().rules,daily:false},woke);
  expect(calendar.tick(Date.UTC(2026,3,28,16)).changed).toBe(false);
  expect(calendar.read().next).toBeNull();
  expect(store.outbox.pending()).toEqual([]);
});

it('prefers explicit manual review to a status draft only in scope',()=>{
  const store = db.comms(owner);
  const item = store.get(store.list({generation:0},visible).rows.find(r => r.excerpt.includes('релиз'))!.id);
  expect(manualByRule(item,{...defaultCommRules,review:'all'})?.reason).toContain('приоритет');
  expect(manualByRule(item,{...defaultCommRules,review:'mail'})).toBeUndefined();
  expect(manualByRule(item,{...defaultCommRules,draftStatus:false})?.group).toBe('manual');
  expect(manualByRule(item,defaultCommRules)).toBeUndefined();
});
