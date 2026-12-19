import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {until} from './workflow.mjs';

export const ref=({id,version,digest})=>({id,version,digest});
export const day=()=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export const totals=app=>app.page.evaluate(date=>window.flow.activity.query({from:date,to:date,who:'all',groupBy:'channel'}),day());
export const history=(app,row)=>app.page.evaluate(s=>window.flow.comms.history(s),{...app.session,...ref(row)});
export async function projected(app,row) {
  return until(app.page,async s=>{
    const data=await window.flow.comms.history(s);
    return data.entries.length && data.entries.every(e=>e.log) && data;
  },{...app.session,...ref(row)},8000);
}
export async function checkActivity(app) {
  const report=await totals(app);
  assert.equal(report.totals.sent,2);
  for (const [channel,edit,approve,reject] of [['mattermost',1,1,0],['mail',0,1,0],['telegram',0,0,1]]) {
    const group=report.groups.find(g=>g.group===channel)?.totals;
    assert.ok(group,channel);
    assert.deepEqual([group.draft,group.edit,group.approve,group.reject,group.sent],[1,edit,approve,reject,approve]);
  }
  const events=await app.page.evaluate(date=>window.flow.activity.day({date,who:'all'}),day());
  const deliveries=events.items.filter(e=>e.kind==='sent');
  assert.equal(deliveries.length,2);
  assert.ok(deliveries.every(e=>e.itemId));
  return {report,events};
}
export async function privateStorage(app,home,markers) {
  const {page}=app;
  const path=await page.evaluate(()=>window.flow.logs.exportForSupport('current'));
  assert.equal(await page.evaluate(()=>window.flow.settings.export()),'flow.export.toml');
  const include=[gunzipSync(await readFile(join(home,path))),await readFile(join(home,'flow.export.toml'))];
  for (const filename of await readdir(join(home,'logs'),{recursive:true})) {
    if (/\.(?:jsonl|log)$/.test(filename)) include.push(await readFile(join(home,'logs',filename)));
  }
  for (const value of include) for (const marker of markers) assert.equal(value.includes(marker),false,'Unexpected message in diagnostics');
  return include;
}
