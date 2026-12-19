import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {access,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {exerciseComm} from './support/comm.mjs';
import {checkActivity,privateStorage,ref,history,projected,totals} from './support/comm-history.mjs';
import {until} from './support/workflow.mjs';

const setup=async app=>{
  for (const channel of ['mattermost','mail','telegram']) {await app.configure(channel);await app.refresh(channel);}
  const all=await until(app.page,async s=>{
    const {rows}=await window.flow.comms.list(s);
    return rows.length===9 && rows.every(r=>r.status!=='analyzing') && rows;
  },app.session);
  return channel=>all.find(r=>r.status==='draft' && r.channel===channel);
};
const marker='Проверка видимости правки №552314.';
const note='В ответе о проверке указывать срок следующего шага.';
test('audits two real local receipts and links an edit to a separately approved work preference', {timeout:72000},
  ()=>exerciseComm(async({open,home})=>{
    const app=await open();
    const {page,session}=app;
    const draft=await setup(app);
    const original=draft('mattermost');
    const prefs=await page.evaluate(s=>window.flow.memory.settings(s),session);
    await page.evaluate(s=>window.flow.memory.configure(s),{...session,...prefs,value:{...prefs.value,automatic:['agent','repo','workflow']}});
    await app.decide(original,'edit',{text:marker});
    const edited=await app.detail(original.id);
    await app.decide(edited,'approve');
    await app.decide(draft('mail'),'approve');
    await app.decide(draft('telegram'),'reject');
    const item=await app.detail(original.id);
    const data=await projected(app,item);
    assert.deepEqual(data.entries.map(e=>e.kind),['sent','approve','edit','draft']);
    const correction=data.entries.find(e=>e.kind==='edit');
    assert.equal(correction.digest,original.digest);
    assert.equal(data.entries[0].digest,edited.digest);
    await assert.rejects(history(app,original));
    const view=await checkActivity(app);
    assert.equal(JSON.stringify(view).includes(marker),false);
    assert.equal(JSON.stringify(data).includes(marker),false);
    const origin={kind:'message',...ref(item),decision:correction.decision};
    const suggest=(origin,text=note)=>page.evaluate(s=>window.flow.memory.suggest(s),{...session,origin,text});
    await assert.rejects(suggest({...origin,decision:randomUUID()}));
    await assert.rejects(suggest({...origin,...ref(original)}));
    await assert.rejects(suggest({...origin,...ref(await app.detail(draft('mail').id))}));
    await page.evaluate(id=>{location.hash='#/inbox/messages?item='+id;},original.id);
    await page.locator('.comm-history > summary').click();
    const panel=page.locator('.comm-history');
    await panel.getByText('Вы сохранили правку').waitFor();
    await panel.getByRole('link',{name:'Событие в журнале'}).first().click();
    await page.getByRole('link',{name:'Открыть решение в беседе'}).first().click();
    await page.locator('.comm-history > summary').click();
    await page.getByText('Запомнить правило из правки').click();
    await panel.getByRole('textbox').fill(note);
    await panel.getByRole('button',{name:'Запомнить',exact:true}).click();
    await panel.getByText('Проверьте предложение во «Входящих».').waitFor();
    const file=join(home,'memory','people.md');
    await assert.rejects(access(file),{code:'ENOENT'});
    const cards=await page.evaluate(s=>window.flow.inbox.memory(s),session);
    assert.equal(cards.length,1);
    assert.deepEqual(cards[0].proposal.source,{kind:'message',internal:false,external:'yes',id:original.id,decision:correction.decision});
    await page.evaluate(()=>{location.hash='#/inbox';});
    const card=page.getByRole('article',{name:'Предложение памяти'});
    await card.getByRole('link',{name:'Правка ответа в беседе'}).waitFor();
    await card.getByRole('button',{name:'Принять заметку'}).click();
    await card.waitFor({state:'detached'});
    const written=await readFile(file,'utf8');
    assert.ok(written.includes(note));
    assert.ok(written.includes('src:message/'+original.id));
    assert.ok(written.includes('decision:'+correction.decision));
    assert.equal(written.includes(marker),false);
    const raw=await privateStorage(app,home,[marker,note,item.posts[0].text,'vera@example.invalid','?signature=']);
    assert.equal(raw[0].includes(original.id),false);
    const next=await open();
    await checkActivity(next);
    assert.equal((await next.page.evaluate(s=>window.flow.memory.list(s),next.session)).items.some(r=>r.entry.text===note),true);
    const trace=await history(next,item);
    assert.deepEqual(trace,data);
    await next.configure('mattermost',false);
    await assert.rejects(history(next,item));
    assert.equal((await totals(next)).totals.sent,1);
    const log=correction.log;
    assert.deepEqual(await next.page.evaluate(({session,seq})=>window.flow.logs.query({source:session,seq}),log),[]);
  }));

test('a candidate loses its source after a newer letter or revocation and cannot be approved',()=>exerciseComm(async({open,home})=>{
  const app=await open(),{page,session}=app;
  const draft=await setup(app);
  const cards=()=>page.evaluate(s=>window.flow.inbox.memory(s),session);
  for (const channel of ['mail','mattermost']) {
    const item=draft(channel);
    await app.decide(item,'edit',{text:marker});
    const updated=await app.detail(item.id);
    const revision=(await history(app,updated)).entries.find(e=>e.kind==='edit');
    const origin={kind:'message',...ref(updated),decision:revision.decision};
    const result=await page.evaluate(s=>window.flow.memory.suggest(s),{...session,origin,text:note});
    assert.equal(result,'pending');
    const [card]=await cards();
    assert.ok(card);
    if (channel==='mail') await page.evaluate(s=>window.flow.comms.sampleReply(s),{...session,...ref(updated)});
    else await app.configure(channel,false);
    await assert.rejects(page.evaluate(s=>window.flow.inbox.decideMemory(s),
      {...session,input:{...ref(card),decision:'approve'}}));
    assert.equal((await cards()).length,0);
    await assert.rejects(access(join(home,'memory','people.md')),{code:'ENOENT'});
  }
}));
