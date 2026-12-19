import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import {day,history,projected} from './support/comm-history.mjs';
import { exerciseComm } from './support/comm.mjs';
import { prepareMessage,receiveMessage,finishMessage } from './support/comm-workflow.mjs';

const channels=['mattermost','mail','telegram'];
for (const decision of ['approve','reject']) test('communication node '+decision+' is gated by three separate inbox decisions',
  {timeout:260000},()=>exerciseComm(async({open})=>{
    const app=await open();
    for (const channel of channels) await app.configure(channel);
    const plans=[];
    for (const channel of channels) plans.push(await prepareMessage(app,channel));
    assert.deepEqual((await app.list()).rows,[]);
    for (const {id,graph} of plans) {
      const channel=graph.trigger.source;
      const {run,item,detail}=await receiveMessage(app,id,channel);
      assert.equal(detail.target.channel,channel);
      assert.equal(detail.receipt,undefined);
      const text='Скажите, пожалуйста, к какому сроку нужна проверка?';
      await app.decide(item,'edit',{text});
      await assert.rejects(app.decide(item,'approve'));
      const edited=await app.detail(item.id);
      await assert.rejects(app.decide(edited,'approve',{target:{channel:'telegram'}}));
      await app.decide(edited,decision);
      const result=await finishMessage(app,run);
      assert.equal(result.status,decision==='approve'?'completed':'cancelled');
      const latest=await app.detail(item.id);
      assert.equal(latest.status,decision==='approve'?'sent':'rejected');
      assert.equal(latest.posts.filter(p=>p.self).length,decision==='approve'?1:0);
      if (decision==='approve') {
        assert.deepEqual(latest.receipt.target,detail.target);
        assert.equal(latest.posts.at(-1).text,text);
        const {page,session}=app;
        await page.evaluate(id=>{location.hash='#/processes?run='+id;},run.id);
        await page.locator('.run-detail').getByRole('button',{name:'Следить',exact:true}).click();
        await page.getByRole('button',{name:'Начать наблюдение'}).click();
        const link=page.locator('.run-detail').getByRole('link',{name:/Следим до/});
        await link.click();
        const [watch]=await page.evaluate(s=>window.flow.watches.list(s),session);
        assert.equal(watch.runId,run.id);
        assert.equal(watch.target,item.id);
        await page.getByRole('button',{name:'Снять',exact:true}).click();
        await page.getByText('Наблюдение снято.').waitFor();
      }
      await assert.rejects(app.decide(edited,decision));
      await app.refresh(channel);
      assert.equal((await app.page.evaluate(async id=>(await window.flow.runs.list()).filter(r=>r.workflowId===id),id)).length,1);
    }
  },{engine:true}));
test('a notice has a separate bot destination and an unknown receipt never resumes a run',
  {timeout:125000},()=>exerciseComm(async({open,home})=>{
    const app=await open();
    await app.configure('mail');await app.configure('mattermost',true,true,'notices');
    const {id}=await prepareMessage(app,'mail',true);
    const {run,item,detail}=await receiveMessage(app,id,'mail');
    assert.equal(detail.target.sender,'bot');
    assert.equal(detail.target.room,'pay-dev');
    assert.equal(detail.draft.includes('стенд'),false);
    await writeFile(join(home,'state/comm-receipts'),'blocked');
    await app.decide(item,'approve');
    const unknown=await app.detail(item.id);
    assert.equal(unknown.status,'unknown');
    await app.decide(unknown,'check');
    assert.equal((await app.detail(item.id)).status,'unknown');
    assert.equal(await app.page.evaluate(async id=>(await window.flow.runs.list()).find(r=>r.id===id).status,run.id),'waiting');
    await app.configure('mattermost',false,false,'notices');
    assert.equal((await finishMessage(app,run)).status,'cancelled');
  },{engine:true}));

test('a bot receipt stays visible without exposing the workflow of its disconnected source', {timeout:125000},()=>
  exerciseComm(async({open})=>{
    const app=await open();
    await app.configure('mail');await app.configure('mattermost',true,true,'notices');
    const {id}=await prepareMessage(app,'mail',true);
    const {run,item}=await receiveMessage(app,id,'mail');
    await app.decide(item,'approve');
    assert.equal((await finishMessage(app,run)).status,'completed');
    const bot=await app.detail(item.id);
    const audit=await projected(app,bot);
    assert.deepEqual(audit.runs,[run.id]);
    await app.configure('mail',false);
    const clean=await history(app,bot);
    assert.deepEqual(clean.runs,[]);
    assert.equal(JSON.stringify(clean).includes(run.id),false);
    const facts=await app.page.evaluate(date=>window.flow.activity.day({date,who:'all'}),day());
    const own=facts.items.filter(e=>e.itemId===item.id);
    assert.equal(own.filter(e=>e.kind==='sent').length,1);
    assert.ok(own.every(e=>!e.runId && !e.workflowId && !e.repo));
    for (const {session,seq} of own.map(e=>e.log)) {
      const lines=await app.page.evaluate(q=>window.flow.logs.query(q),{source:session,seq});
      assert.equal(lines.length,1);
      assert.equal(JSON.stringify(lines).includes(run.id),false);
      assert.equal(JSON.stringify(lines).includes(id),false);
    }
    assert.equal(JSON.stringify(facts).includes(run.id),false);
  },{engine:true}));
