import assert from 'node:assert/strict';
import {prepareMessage,receiveMessage,finishMessage} from './comm-workflow.mjs';
import {until} from './workflow.mjs';
import {history,totals} from './comm-history.mjs';
import {checkStorage} from './check-storage.mjs';

export const channels=['mattermost','mail','telegram'];
export const ref=({id,version,digest})=>({id,version,digest});
export const status=(page,id)=>page.evaluate(id=>window.flow.runs.get(id),id);
export const notices=({page,session})=>page.evaluate(s=>window.flow.inbox.watches(s),session);
export const hits=({page,session})=>page.evaluate(s=>window.flow.watches.hits(s),session);
export const reply=({page,session},row)=>page.evaluate(s=>window.flow.comms.sampleReply(s),{...session,...ref(row)});
export const waiting=async(app,id)=>until(app.page,async({id,s})=>{
  const run=await window.flow.runs.get(id);
  if (run.finishedAt) throw new Error('Terminated before reply '+JSON.stringify(run.steps));
  return run.status==='waiting' && run.steps.at(-1).kind==='wait' &&
    (await window.flow.watches.list(s)).find(w=>w.runId===id);
},{id,s:app.session});

export async function waitScenario({open,home},outcome) {
  const app=await open();
  const {page,session}=app;
  const plans=[];
  await page.evaluate(()=>{location.hash='#/inbox/messages';});
  for (const name of ['Mattermost','Почта','Telegram']) {
    const section=page.getByRole('region',{name,exact:true});
    await section.getByRole('button',{name:'Подключить без загрузки'}).click();
    await section.getByText('Сообщения ещё не загружены').waitFor();
  }
  assert.equal((await app.list()).rows.length,0);
  for (const channel of channels) {
    const plan=await prepareMessage(app,channel,false,{},outcome==='timeout'?3:90);
    assert.equal(plan.graph.nodes[2].type,'awaitReply');
    plans.push(plan);
  }
  assert.deepEqual(await page.evaluate(s=>window.flow.watches.list(s),session),[]);
  for (const {id,graph,version} of plans) {
    const channel=graph.trigger.source;
    const {run,item}=await receiveMessage(app,id,channel);
    await app.decide(item,'approve');
    const sent=await app.detail(item.id);
    assert.equal(sent.status,'sent');
    assert.ok(sent.receipt.operation);
    const early=outcome==='reply' && channel==='mattermost';
    if (early) await reply(app,sent);
    else {
      const watch=await waiting(app,run.id);
      assert.equal(watch.creator,'process');
      assert.equal(watch.target,item.id);
      assert.equal(watch.source,channel);
      const overview=await page.evaluate(()=>window.flow.runs.overview());
      assert.equal(overview.totals.replies,1);
      assert.equal(overview.totals.running,0);
      assert.equal(overview.periods.filter(span=>span.runId===run.id).at(-1).phase,'reply');
      assert.equal((await hits(app)).some(h=>h.watchId===watch.id),false);
      await assert.rejects(page.evaluate(s=>window.flow.watches.update(s),{...session,id:watch.id,
        patch:{revision:watch.revision,repeat:true}}));
      if (outcome==='reply') {
        await page.evaluate(id=>{location.hash='#/inbox/messages?item='+id;},item.id);
        await page.getByRole('button',{name:'Получить учебный ответ'}).click();
      }
    }
    const final=await finishMessage(app,run);
    const result=await status(page,run.id);
    assert.equal(final.status,'completed',JSON.stringify(result.steps));
    assert.deepEqual(result.version,version);
    assert.deepEqual(result.steps.map(s=>s.kind),['dispatch','agent','communicate','wait','compose']);
    assert.ok(result.steps.every(s=>s.status==='completed'));
    const latest=await app.detail(item.id);
    assert.equal(latest.posts.filter(p=>p.self).length,1);
    assert.equal(result.conversationId,item.id);
    const audit=await history(app,latest);
    assert.deepEqual(audit.runs,[run.id]);
    assert.equal(audit.entries.filter(e=>e.kind==='sent').length,1);
    const {groups}=await totals(app);
    const metrics=groups.find(g=>g.group===channel).totals;
    assert.equal(metrics.sent,1);
    if (outcome==='timeout') assert.ok(metrics.replyMs>0);
    const [hit,...rest]=(await hits(app)).filter(h=>h.runId===run.id);
    assert.ok(hit);
    assert.equal(rest.length,0);
    assert.equal(hit.expired,outcome==='timeout');
    assert.equal((await notices(app)).some(c=>c.hit.watchId===hit.watchId),false);
    if (outcome==='reply') {
      assert.equal(latest.status,'info');
      assert.equal(latest.posts.at(-1).self,false);
      assert.equal(JSON.stringify(result).includes(latest.posts.at(-1).text),false);
      assert.match(result.steps.at(-1).summary,/Ответ доступен в исходной беседе/);
      await assert.rejects(reply(app,sent));
    } else {
      assert.equal(latest.status,'draft');
      assert.match(latest.draft,/Напомню/);
      assert.equal(latest.runId,undefined);
      assert.equal(latest.operation,undefined);
      await app.decide(latest,'reject');
    }
    await assert.rejects(app.decide(item,'approve'));
    await app.refresh(channel);
    assert.equal((await page.evaluate(async id=>(await window.flow.runs.list()).filter(r=>r.workflowId===id),id)).length,1);
    if (outcome==='reply') {
      await page.evaluate(id=>{location.hash='#/processes?run='+id;},run.id);
      await page.locator('.run-detail').getByText(/Ответ доступен в исходной беседе/).waitFor();
      const first=result.steps.at(-1);
      const lines=()=>page.evaluate(run=>window.flow.logs.query({source:'all',run}),run.id);
      assert.ok((await lines()).length>0);
      await app.configure(channel,false);
      assert.deepEqual(await lines(),[]);
      assert.equal((await page.evaluate(()=>window.flow.logs.list({kind:'run'}))).some(r=>r.id===run.id),false);
      await assert.rejects(page.evaluate(q=>window.flow.memory.suggest(q),{...session,
        origin:{kind:'step',run:run.id,step:first.id},text:first.summary}));
      await page.getByRole('heading',{name:'Прогон недоступен'}).waitFor();
      await assert.rejects(status(page,run.id));
      assert.equal((await page.evaluate(async id=>(await window.flow.runs.list()).some(r=>r.id===id),run.id)),false);
      const overview=await page.evaluate(()=>window.flow.runs.overview());
      assert.equal(overview.totals.completed,0);
      assert.equal(overview.periods.some(p=>p.runId===run.id),false);
      assert.equal(overview.runs.some(r=>r.id===run.id),false);
    }
  }
  await checkStorage(home);
}
