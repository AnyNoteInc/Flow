import assert from 'node:assert/strict';
import { until } from './workflow.mjs';
import { choose } from './select.mjs';

export const button = (page,name)=>page.getByRole('button',{name,exact:true});
export async function prepareMessage(app,channel,notice=false,update={},timeoutSeconds) {
  const {page}=app;
  const previous=(await app.list()).rows.filter(r=>r.runId).map(r=>r.runId).sort();
  await page.getByRole('link',{name:'Процессы',exact:true}).click();
  await page.locator('.engine-panel [data-state=ready]').waitFor({timeout:80000});
  const details=page.locator('.message-example');
  if (!(await details.evaluate(el=>el.open))) await details.locator('summary').click();
  const areas=await page.evaluate(()=>window.flow.comms.areas());
  await choose(details.locator('.flow-select'), String(areas.findIndex(area=>area.trigger.source===channel)));
  if (timeoutSeconds===undefined) await details.getByLabel('Ждать ответа').uncheck();
  else {
    await details.getByLabel('Ждать ответа').check();
    await details.getByLabel('Срок в секундах').fill(String(timeoutSeconds));
  }
  await button(page,'Создать «Уточнить срок»').click();
  await button(page,'Протестировать').waitFor();
  const id='request-date-'+channel;
  const template=await page.evaluate(id=>window.flow.workflows.get(id),id);
  const graph={...template.draft.graph,...update};
  const last=graph.nodes.find(n=>n.type==='communicate');
  if (notice) last.parameters={target:'notice',connection:'mm-notices',room:'pay-dev'};
  assert.equal(graph.trigger.source,channel);
  assert.equal(graph.schemaVersion,2);
  const {version,report}=await page.evaluate(async({graph,old})=>{
    const {workflows}=window.flow;
    const {revision,digest}=await workflows.saveDraft({graph,expected:old});
    const version={revision,digest};
    const report=await workflows.test({id:graph.id,version,testId:crypto.randomUUID()});
    return {version,report};
  },{graph,old:{revision:template.draft.revision,digest:template.draft.digest}});
  assert.equal(report.ok,true,report.reason);
  assert.equal(report.sent,0);
  assert.deepEqual((await app.list()).rows.filter(r=>r.runId).map(r=>r.runId).sort(),previous);
  const card=await page.evaluate(async target=>{
    const {id}=await window.flow.workflows.requestPublication({...target,action:'publish'});
    return (await window.flow.inbox.publications()).find(r=>r.id===id);
  },{id,version});
  assert.ok(card.content.commGrant);
  assert.ok(card.content.channels.includes(notice?'pay-dev':channel));
  const status=await page.evaluate(async({id,digest,version})=>{
    const result=await window.flow.inbox.decidePublication({id,digest,version,decision:'approve'});
    return result.status;
  },card);
  assert.equal(status,'approved');
  assert.equal((await page.evaluate(id=>window.flow.workflows.get(id),id)).deployment,'ready');
  return {id,graph,version};
}
export async function receiveMessage(app,id,channel) {
  await app.refresh(channel);
  const run=await until(app.page,async id=>(await window.flow.runs.list()).find(r=>r.workflowId===id && (r.status==='waiting'||r.finishedAt)),id);
  assert.equal(run.status,'waiting',JSON.stringify(await app.page.evaluate(()=>window.flow.runs.list())));
  const item=(await app.list()).rows.find(r=>r.runId===run.id);
  assert.equal(item?.status,'draft');
  return {run,item,detail:await app.detail(item.id)};
}
export function finishMessage(app,run) {
  return until(app.page,async id=>(await window.flow.runs.list()).find(r=>r.id===id && r.finishedAt),run.id);
}
