import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { prepareSummary,until } from './support/workflow.mjs';

test('a published inbox trigger starts n8n once in the absence of Sentry and cannot send a legacy draft',
  {timeout:125000,skip:process.env.FLOW_QA_ENGINE!=='1'},()=>exerciseComm(async({open})=>{
    const { page,configure,refresh,list }=await open();
    await configure();
    const trigger=await page.evaluate(async()=>(await window.flow.comms.areas()).find(s=>s.source==='mattermost'));
    const {id}=await prepareSummary(page,{id:'incoming-payments',trigger,schemaVersion:2});
    assert.deepEqual((await list()).rows,[]);
    await refresh();await refresh();
    const job=await until(page,async id=>(await window.flow.runs.list()).find(r=>r.workflowId===id && r.finishedAt),id);
    assert.equal(job.status,'completed');
    assert.equal(job.event.source,'mattermost');
    assert.equal(job.event.title,'Новое сообщение');
    assert.equal((await page.evaluate(async id=>(await window.flow.runs.list()).filter(r=>r.workflowId===id),id)).length,1);
    const all=await list();
    assert.equal(all.rows.length,3);
    assert.equal(all.rows.some(r=>r.status==='sent'),false);
  },{engine:true}));
