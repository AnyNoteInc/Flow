import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {openStorage,type Storage} from '@flow/db';
import {messageWatch,standardLimits,type CommChannel,type CommPost,type CommTarget,type WatchVerdict} from '@flow/shared';
import {createWatcher,type Watcher,type WatchOptions} from './index.js';

const owner='a'.repeat(64),foreign='b'.repeat(64);
const day=86400000,time=Date.UTC(2026,1,1);
let home:string,db:Storage,engine:Watcher,clock:number,access:boolean,telegramReady:boolean;
const observer={creator:'user'} as const;
const check=vi.fn<WatchOptions['check']>();
const notify=vi.fn();
function message(channel:CommChannel,id:number,change:Partial<CommPost>={}):CommPost {
  const externalId=channel==='mail'?id+'@example.invalid':String(id);
  const connection='personal';
  const subject='Проверка';
  const target:CommTarget=channel==='telegram'?{channel,connection,chat:'103',peer:'9',replyTo:externalId}:
    channel==='mail'?{channel,connection,from:'p@example.invalid',mailbox:'me@example.invalid',recipient:'p@example.invalid',
      chain:'1@example.invalid',parent:externalId,subject,references:id===1?[]:['1@example.invalid']}:
    {channel,connection,room:'dev',root:'1',sender:'user',space:'channel'};
  return {actor:channel==='telegram'?'tg-9':'ivan',author:'Иван',subject,externalId,target,text:'Ожидаем к пятнице.',
    at:time+id,revision:1,self:false,kind:'message',...change};
}
async function boot() {
  db=await openStorage(home,{mode:'replay',migrationsFolder:join(import.meta.dirname,'../../db/migrations')});
  engine=createWatcher({store:db.watches,current:()=>owner,telegramReady:()=>telegramReady,limits:()=>standardLimits,permitted:()=>access,check,notify,
    sensitive:text=>text.includes('private-test'),now:()=>clock,failed:()=>{throw new Error('Unable to check')}});
}
function add(post:CommPost,who=owner,flush=true) {
  const store=db.comms(who);
  const {channel,connection}=post.target;
  if (!store.access(post.target).enabled) store.configure({...store.access(post.target),enabled:true,allowReply:true});
  const insert=(after:number,posts:CommPost[])=>store.ingest({subscription:randomUUID(),batch:randomUUID(),channel,connection,
    after,next:after+1,posts,baseline:after===0},clock);
  if (!store.cursor(post.target)) insert(0,[]);
  const before=store.events.cursor();
  const [thread]=insert(store.cursor(post.target),[post]);
  const [id]=store.events.notices(before);
  if (id && flush) engine.message(owner,id);
  return {thread:thread!,id:id!};
}
beforeEach(async()=>{
  home=mkdtempSync(join(tmpdir(),'flow-watch-comms-'));
  for(const dir of ['state','backups']) mkdirSync(join(home,dir));
  clock=time+100;access=true;telegramReady=true;notify.mockReset();
  check.mockReset().mockResolvedValue({match:true,summary:'Срок согласован.'});
  await boot();
});
afterEach(async()=>{await engine.close();db.close();rmSync(home,{recursive:true,force:true});});
const channels=['mattermost','mail','telegram'] as const;
it.each(channels)('checks meaning for %s only after identifying the exact new incoming post',async channel=>{
  const first=add(message(channel,1));
  const input=messageWatch(channel,first.thread);
  const watch=engine.create(owner,{...input,condition:{...input.condition,meaning:'Назван срок?'}},observer);
  expect(Date.parse(watch.expiresAt)).toBe(clock+14*day);
  expect(()=>engine.create(foreign,input,observer)).toThrow();
  engine.message(owner,first.id);
  add(message(channel,2,{at:time}));
  add(message(channel,3,{actor:'self',self:true}));
  add(message(channel,4,{actor:'another'}));
  add(message(channel,5,{revision:2}));
  const {target}=message(channel,6);
  const neighbour:CommTarget=target.channel==='mail'?{...target,chain:'another@example.invalid'}:
    target.channel==='mattermost'?{...target,root:'other'}:{...target,chat:'987'};
  add(message(channel,6,{target:neighbour}));
  const another=message(channel,7);
  add({...another,target:{...another.target,connection:'other'}});
  add(message(channel,8),foreign);
  if (channel==='mail') {
    for (const [i,patch] of [{subject:'Другой вопрос'},{from:'other@example.invalid'},{references:[]}].entries()) {
      const mail=message(channel,9+i);
      const target=mail.target;
      if (target.channel==='mail') add({...mail,target:{...target,...patch},subject:patch.subject??mail.subject});
    }
  }
  await engine.idle();
  expect(check).not.toHaveBeenCalled();
  const valid=add(message(channel,15));
  engine.message(owner,valid.id);
  await engine.idle();
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0]?.[1]).toEqual({text:'Ожидаем к пятнице.',meaning:'Назван срок?'});
  expect(engine.hits(owner)).toMatchObject([{eventId:valid.id,watchId:watch.id}]);
  expect(engine.hits(foreign)).toHaveLength(0);
  expect(engine.get(owner,watch.id).status).toBe('triggered');
  add(message(channel,16));
  expect(check).toHaveBeenCalledOnce();
});
it('shares a single stream for a hundred watches and keeps repeat hits distinct by event',()=>{
  const {thread}=add(message('mattermost',1));
  const input=messageWatch('mattermost',thread);
  for(let i=0;i<100;i++) engine.create(owner,{...input,repeat:true,condition:{event:'mattermost.mention'}},observer);
  expect(()=>engine.create(owner,input,observer)).toThrow();
  add(message('mattermost',2));
  expect(engine.hits(owner)).toHaveLength(0);
  const hit=add(message('mattermost',3,{kind:'mention'}));
  engine.message(owner,hit.id);
  expect(notify.mock.calls.filter(([,event])=>!!event)).toHaveLength(100);
  expect(engine.list(owner).every(w=>w.status==='waiting')).toBe(true);
  add(message('mattermost',4,{kind:'mention'}));
  expect(notify.mock.calls.filter(([,event])=>!!event)).toHaveLength(200);
  expect(check).not.toHaveBeenCalled();
  expect(db.comms(owner).cursor(message('mattermost',1).target)).toBe(5);
},20_000);
it('skips past messages after a runtime reset, permission changes and sleep',async()=>{
  const {thread}=add(message('telegram',1));
  const watch=engine.create(owner,{...messageWatch('telegram',thread),repeat:true},observer);
  await engine.close();db.close();
  rmSync(join(home,'state'),{recursive:true});mkdirSync(join(home,'state'));
  await boot();
  expect(add(message('telegram',1)).thread).toBe(thread);
  expect(engine.hits(owner)).toHaveLength(0);
  add(message('telegram',2));
  expect(engine.hits(owner)).toHaveLength(1);
  access=false;engine.permissions();
  add(message('telegram',3));
  expect(engine.get(owner,watch.id).error).toBe('denied');
  access=true;engine.permissions();
  add(message('telegram',4));
  expect(engine.hits(owner)).toHaveLength(2);
  engine.suspend();clock+=15*day;engine.resume();engine.resume();
  add(message('telegram',5));
  expect(engine.hits(owner)).toHaveLength(3);
  expect(engine.get(owner,watch.id).status).toBe('expired');
});
it('discards a pending verdict after a message edit',async()=>{
  const {thread}=add(message('mail',1));
  const input=messageWatch('mail',thread);
  engine.create(owner,{...input,condition:{...input.condition,meaning:'Когда?'}},observer);
  let done!:(value:WatchVerdict)=>void;
  check.mockImplementationOnce(()=>new Promise(resolve=>{done=resolve}));
  add(message('mail',2));
  add(message('mail',2,{revision:2,text:'Новая версия'}));
  done({match:true,summary:'Старый ответ.'});
  await engine.idle();
  expect(engine.hits(owner)).toHaveLength(0);
});

it('withdraws a deferred semantic check as soon as the connection revision changes',async()=>{
  const {thread}=add(message('mail',1));
  const input=messageWatch('mail',thread);
  engine.create(owner,{...input,condition:{...input.condition,meaning:'Согласована дата?'}},observer);
  engine.suspend();
  add(message('mail',2));
  const box=db.comms(owner);
  box.configure({...box.access(message('mail',1).target),allowReply:false});
  engine.permissions();
  engine.resume();
  await engine.idle();
  expect(check).not.toHaveBeenCalled();
  const reply=message('mail',3);
  if (reply.target.channel==='mail') reply.target.references.push('2@example.invalid');
  add(reply);
  await engine.idle();
  expect(check).toHaveBeenCalledOnce();
});

it('never submits the Telegram candidate before unlock, then checks the stored post exactly once',async()=>{
  const {thread}=add(message('telegram',1));
  const input=messageWatch('telegram',thread);
  engine.create(owner,{...input,condition:{...input.condition,meaning:'Согласована дата?'}},observer);
  telegramReady=false;
  add(message('telegram',2));
  access=false;engine.permissions();
  await engine.idle();
  expect(check).not.toHaveBeenCalled();
  telegramReady=true;access=true;engine.permissions();
  await engine.idle();
  expect(check).toHaveBeenCalledOnce();
  expect(engine.hits(owner)).toHaveLength(1);
});

it('keeps the author pinned across a permission change and ignores a deleted anchor',()=>{
  const {thread}=add(message('mattermost',1));
  const input=messageWatch('mattermost',thread);
  engine.create(owner,{...input,repeat:true},observer);
  add(message('mattermost',2,{actor:'different'}));
  const box=db.comms(owner);
  box.configure({...box.access(message('mattermost',1).target),allowReply:false});
  engine.permissions();
  add(message('mattermost',3,{actor:'different'}));
  expect(engine.hits(owner)).toHaveLength(0);
  add(message('mattermost',4));
  expect(engine.hits(owner)).toHaveLength(1);
  add(message('mattermost',1,{kind:'deleted',revision:2,text:'Сообщение удалено'}));
  add(message('mattermost',5));
  expect(engine.hits(owner)).toHaveLength(1);
});

it('rolls back an inbox consumption if opening a reply fails, then consumes it once',()=>{
  const {thread}=add(message('mail',1));
  engine.create(owner,messageWatch('mail',thread),observer);
  add(message('mail',2));
  const [card]=db.notices.list(owner);
  const {id,version,digest}=card!;
  const ref={id,version,digest};
  const store=db.comms(owner);
  const before=store.get(thread);
  expect(()=>db.notices.consume(owner,ref,()=>{
    store.followUp(before,'Черновик напоминания');
    throw new Error('Lost approval');
  })).toThrow();
  expect(store.get(thread)).toEqual(before);
  expect(db.notices.get(owner,id)).toEqual(card);
  expect(db.notices.consume(owner,ref,()=>thread)).toBe(thread);
  expect(()=>db.notices.consume(owner,ref,()=>thread)).toThrow();
});

it.each(['actor','recipient'])('keeps an expiry informational after a change of %s',change=>{
  const {thread}=add(message('mail',1));
  engine.create(owner,{...messageWatch('mail',thread),condition:{event:'mail.reply',contains:'согласовано'},onExpiry:'draft'},observer);
  const reply=message('mail',2);
  if (change==='actor') reply.actor='other';
  else if (reply.target.channel==='mail') reply.target.recipient='other@example.invalid';
  add(reply);
  clock+=15*day;engine.tick();
  const [expiry]=engine.hits(owner);
  expect(expiry?.expired).toBe(true);
  expect(expiry?.messageDigest).toBeUndefined();
});
