import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

const channels=[
  ['mattermost','Олег','Следи за ответом Олега в Mattermost','Олега'],
  ['mail','Вера','Следи за письмом Веры о стенде','Веры'],
  ['telegram','Денис','Следи за ответом Дениса в Telegram','Дениса'],
];
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const nav=(page,name)=>page.getByRole('link',{name,exact:true}).click();
const openThread=(page,id)=>page.evaluate(id=>{location.hash='#/inbox/messages?item='+id;},id);
const ready=async(app,channel,author)=>{
  await app.configure(channel);await app.refresh(channel);
  const row=await until(app.page,async({s,author})=>(await window.flow.comms.list(s)).rows.find(r=>r.author===author &&
    ['manual','draft'].includes(r.status)),{s:app.session,author},6000);
  return row;
};
const watchList=page=>page.evaluate(async()=>{
  const {generation}=await window.flow.chat.state('main');
  return window.flow.watches.list({generation});
});
for (const [channel,author,prompt,who] of channels) {
  test(channel+' creates through chat, edits in watches, checks meaning on a real recorded Codex turn and cancels in the thread',
    {timeout:52000},()=>exerciseComm(async({open})=>{
      const app=await open();
      const {page}=app;
      page.setDefaultTimeout(8000);
      const row=await ready(app,channel,author);
      await nav(page,'Чат');
      await page.getByLabel('Маршрут чата').selectOption('watch');
      await button(page,prompt).click();
      await button(page,'Отправить сообщение').click();
      await nav(page,'Открыть наблюдение');
      const [created]=await watchList(page);
      assert.equal(created.target,row.id);
      assert.equal(created.creator,'agent');
      const {generation}=await page.evaluate(()=>window.flow.chat.state('main'));
      await button(page,'Изменить').click();
      await page.getByRole('switch',{name:/Проверка Codex/}).check();
      await page.getByRole('switch',{name:/Продолжить после/}).check();
      await button(page,'Сохранить изменения').click();
      await page.getByText('Изменения сохранены.').waitFor();
      const [changed]=await watchList(page);
      assert.equal(changed.repeat,true);
      assert.equal(changed.condition.meaning,'Указан срок или время');
      await nav(page,'Открыть беседу');
      await button(page,'Получить учебный ответ').click();
      const receipt=await until(page,async s=>(await window.flow.inbox.watches(s))[0],{generation},8500);
      assert.equal(receipt.hit.watchId,created.id);
      assert.notEqual(receipt.hit.summary,'Получен ответ в беседе.');
      const [after]=await watchList(page);
      assert.deepEqual(after.condition,changed.condition);
      await nav(page,'Входящие');
      const card=page.getByRole('article',{name:'Наблюдение · '+row.subject});
      await card.getByText(receipt.hit.summary).waitFor();
      await button(card,'Ответить').click();
      await page.getByLabel('Текст ответа').waitFor();
      const next=await page.evaluate(s=>window.flow.comms.get(s),{generation,id:row.id});
      assert.equal(next.status,'manual');
      await button(page,'Снять').click();
      await button(page,'Следить').waitFor();
      assert.equal((await watchList(page))[0].status,'cancelled');
      assert.equal(next.posts.some(p=>p.self),false);
      assert.equal((await page.evaluate(s=>window.flow.inbox.watches(s),{generation}))[0].status,'read');
    }));
  test(channel+' creates and updates a watch via the five tools and removes it in chat',
    {timeout:35000},()=>exerciseComm(async({open})=>{
      const app=await open();
      const {page}=app;
      page.setDefaultTimeout(6000);
      await ready(app,channel,author);
      await nav(page,'Чат');await page.getByLabel('Маршрут чата').selectOption('watch');
      for(const [i,text] of [prompt,'Сообщай о каждом ответе от '+who,'Больше не жди ответа от '+who].entries()){
        await button(page,text).click();
        await button(page,'Отправить сообщение').click();
        await until(page,async revision=>{
          const {generation,busy}=await window.flow.chat.state('main');
          return !busy && (await window.flow.watches.list({generation}))[0]?.revision===revision;
        },i+1,5500);
      }
      const [result]=await watchList(page);
      assert.equal(result.status,'cancelled');
      assert.equal(result.repeat,true);
    }));
}
test('one response makes one notice, unavailable on revocation, with no replay of the old decision',()=>exerciseComm(async({open})=>{
  const app=await open();
  const {page,session}=app;
  const row=await ready(app,'mail','Вера');
  await openThread(page,row.id);
  await button(page,'Следить').click();
  await button(page,'Начать наблюдение').click();
  await button(page,'Получить учебный ответ').waitFor();
  const watch=(await watchList(page))[0];
  const {source,condition,project,target,action,onExpiry,repeat}=watch;
  await page.evaluate(s=>window.flow.watches.create(s),{...session,message:{id:row.id,version:row.version,digest:row.digest},input:{source,condition,project,target,action:{...action,kind:'suggest'},onExpiry,repeat}});
  await button(page,'Получить учебный ответ').click();
  const hits=()=>page.evaluate(s=>window.flow.watches.hits(s),session);
  const cards=()=>page.evaluate(s=>window.flow.inbox.watches(s),session);
  assert.equal((await hits()).length,2);
  const list=await cards();assert.equal(list.length,1);
  const notice=list[0];
  const current=await app.detail(row.id);
  await app.configure('mail',false);
  assert.deepEqual(await cards(),[]);
  assert.deepEqual(await hits(),[]);
  await app.configure('mail');
  assert.deepEqual(await cards(),[]);
  const ref=({id,digest,version})=>({id,digest,version});
  await assert.rejects(page.evaluate(s=>window.flow.inbox.replyToWatch(s),{...session,notice:ref(notice),item:ref(current)}));
}));

const ref=({id,digest,version})=>({id,digest,version});
test('a second letter makes the old watch action stale and only one new watch can consume a card',()=>exerciseComm(async({open})=>{
  const app=await open();
  const {page,session}=app;
  const first=await ready(app,'mail','Вера');
  const input={source:'mail',condition:{event:'mail.reply'},project:'messages',target:first.id,
    action:{kind:'notify'},onExpiry:'notify',repeat:false};
  const create=arg=>page.evaluate(s=>window.flow.watches.create(s),{...session,message:ref(arg),input});
  const simulate=arg=>page.evaluate(s=>window.flow.comms.sampleReply(s),{...session,...ref(arg)});
  const cards=()=>page.evaluate(s=>window.flow.inbox.watches(s),session);
  const reply=(item,notice)=>page.evaluate(s=>window.flow.inbox.replyToWatch(s),{...session,item:ref(item),notice:ref(notice)});
  const again=notice=>page.evaluate(s=>window.flow.inbox.continueWatch(s),{...session,notice:ref(notice)});
  await create(first);await simulate(first);
  const [old]=await cards();
  const second=await app.detail(first.id);
  await assert.rejects(create(first));
  await assert.rejects(simulate(first));
  await create(second);await simulate(second);
  const third=await app.detail(first.id);
  assert.notEqual(second.target.parent,third.target.parent);
  await assert.rejects(reply(third,old));await assert.rejects(again(old));
  const latest=(await cards()).find(card=>card.id!==old.id);
  const results=await Promise.allSettled([again(latest),again(latest)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await watchList(page)).filter(w=>w.status==='waiting').length,1);
  await assert.rejects(reply(third,latest));
  assert.equal((await app.detail(first.id)).status,'info');
}));
test('an expired observation makes a separate escalation card and never sends a message',()=>exerciseComm(async({open})=>{
  const app=await open();
  const {page,session}=app;
  const item=await ready(app,'telegram','Денис');
  await page.evaluate(s=>window.flow.watches.create(s),{...session,message:ref(item),input:{source:'telegram',
    target:item.id,project:'messages',repeat:false,onExpiry:'escalate',expiresAt:new Date(Date.now()+1200).toISOString(),
    action:{kind:'notify'},condition:{event:'telegram.reply'}}});
  const note=await until(page,async s=>(await window.flow.inbox.watches(s)).find(c=>c.hit.expired),session,5500);
  assert.equal(note.hit.action.kind,'escalate');
  await page.getByText(/Эскалация · Ответа в срок нет/).waitFor({timeout:4000});
  assert.equal((await app.detail(item.id)).posts.some(p=>p.self),false);
}));
