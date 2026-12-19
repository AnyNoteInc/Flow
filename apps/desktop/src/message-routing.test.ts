import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { sampleArea, commPage } from '@flow/integrations';
import { summaryGraph, workflowDocument, type CommChannel, type CommPost } from '@flow/shared';
import type { RunAdmission } from '@flow/engine';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { publicationService, revisionOf } from './publication';
import { summaryFixture } from './summary';
import { messageRouting,messageGrant } from './message-routing';

const owner = 'a'.repeat(64), fixtures = summaryFixture('b'.repeat(64));
let account: { owner:()=>string;sessionId:()=>string };
let home:string, db:Storage, catalog:WorkflowCatalog;
let inbox:ReturnType<Storage['comms']>;
let admissions:RunAdmission[], routes:ReturnType<typeof messageRouting>;
let blocked:boolean;
const observe = vi.fn();
beforeEach(async()=>{
  home = mkdtempSync(join(tmpdir(),'flow-source-'));
  for (const folder of ['state','backups','workflows']) mkdirSync(join(home,folder));
  db = await openStorage(home,{migrationsFolder:join(import.meta.dirname,'../../../packages/db/migrations'),mode:'replay'});
  inbox = db.comms(owner);
  account = {owner:()=>owner,sessionId:()=> 'present'};
  catalog = workflowCatalog(home,db.graphs,createRedactor());
  admissions = [];blocked=false;observe.mockClear();
  routes = messageRouting({db,account,catalog,connected:()=>true,observe,deploy:{
    state:()=>blocked ? 'offline' : 'ready',
    enqueue:(workflow,version,event,priority,origin)=>{
      admissions.push(origin!);
      return db.runs.enqueue(workflow,event!,priority,version,origin);
    },
  }});
});
afterEach(()=>{db.close();rmSync(home,{recursive:true,force:true});});
function connect(channel:CommChannel='mattermost') {
  const {post} = sampleArea(channel);
  inbox.configure({...inbox.access(post.target),enabled:true,allowReply:true});
}
function publish(id:string,channel:CommChannel='mattermost',before?:()=>void) {
  const graph = workflowDocument.parse({...summaryGraph(id,'billing-api','billing'),schemaVersion:2,trigger:sampleArea(channel).trigger});
  const service = publicationService(catalog,{validate:fixtures.validate,checked:input=>db.graphs.tested(id,input.version)},
    db,vi.fn(),graph=>messageGrant(db,account,graph));
  const version = revisionOf(catalog.save({graph,expected:null}));
  db.graphs.recordTest({id,version,testId:randomUUID(),ok:true,finishedAt:new Date().toISOString(),executionId:'1',
    fixture:fixtures.fixture,steps:graph.nodes.map(n=>n.id),sent:0,events:3,channel:'billing',summary:'3 ошибки'});
  const card = db.publications.get(service.request({id,version,action:'publish'}).id);
  before?.();
  const result = service.decide({id:card.id,digest:card.digest,version:card.version,decision:'approve'});
  if (result.status === 'approved') {
    catalog.files.write(graph,false,null);
    db.graphs.apply(id,version,'active');
    db.publications.checkpoint(card.id,'applied','1');
  }
  return result;
}
function receive(channel:CommChannel='mattermost',repeats=1) {
  const {trigger:{connection}} = sampleArea(channel);
  let after=0;
  while (true) {
    const page = commPage(channel,connection,after);
    if (!page) break;
    for (let i=0;i<repeats;i++) {
      inbox.ingest({...page,after,channel,connection,batch:randomUUID(),subscription:randomUUID()},Date.now(),routes.select);
      routes.flush();
    }
    after=page.next;
  }
}
it.each(['mattermost','mail','telegram'] as const)('routes %s by immutable references with no private event payload',{timeout:20000},channel=>{
  connect(channel); publish('one',channel); publish('two',channel);
  blocked=true;
  receive(channel,channel==='mattermost'?300:2);
  const post = sampleArea(channel).post;
  const matching = observe.mock.calls.filter(([notice])=>notice.post.text===post.text);
  expect(matching).toHaveLength(1);
  const notice = matching[0]![0];
  expect(inbox.events.destinations()).toHaveLength(2);
  expect(inbox.list({generation:1},()=>true).rows.filter(row=>row.id===notice.thread)).toHaveLength(1);
  expect(admissions).toHaveLength(0);
  blocked=false;
  routes.flush();routes.flush();
  expect(admissions).toHaveLength(2);
  expect(admissions.every(a=>a.sourceEventId===notice.id && a.canStart?.())).toBe(true);
  expect(new Set(admissions.map(a=>a.id)).size).toBe(2);
  expect(inbox.events.destinations()).toHaveLength(0);
  expect(db.routing.observations()).toEqual([]);
  expect(db.routing.deliveries(notice.id)).toEqual([]);
  const sql = new Database(join(home,'state/runtime.db'),{readonly:true});
  try {
    const history = JSON.stringify(sql.prepare('SELECT * FROM events').all()) +
      JSON.stringify(sql.prepare('SELECT action FROM event_destinations').all());
    for (const value of [post.text,post.subject,post.author,owner,'@example.invalid']) expect(history).not.toContain(value);
  } finally {sql.close();}
  const run = db.runs.claim(1,['one','two'])!;
  expect(routes.forStep(run)).toEqual(notice);
  expect(()=>routes.forStep({...run,event:{...run.event,externalId:randomUUID()}})).toThrow();
  expect(routes.permitted(run)).toBe(true);
  expect(routes.permitted({...run,event:{...run.event,project:'fake'}})).toBe(false);
  expect(routes.permitted({...run,event:{...run.event,title:'Changed'}})).toBe(false);
  account.sessionId=()=> 'other-session';
  expect(routes.permitted(run)).toBe(false);
  expect(()=>routes.forStep(run)).toThrow();
  account.sessionId=()=> 'present';
  connect(channel);
  expect(()=>routes.forStep(run)).toThrow();
  account.owner=()=> 'b'.repeat(64);
  expect(admissions[0]?.canStart?.()).toBe(false);
  expect(()=>routes.forStep(run)).toThrow();
});
it('fences the same session at admission, disallows echo and unknown sources, and expires a stale approval',()=>{
  connect();
  expect(publish('one','mattermost',()=>connect()).status).toBe('expired');
  publish('two');
  const {post}=sampleArea('mattermost');
  const changed:CommPost = {...post,target:{...post.target,connection:'another'}};
  expect(routes.select(changed)).toEqual([]);
  expect(routes.select({...post,self:true})).toEqual([]);
  const packet = {channel:post.target.channel,connection:post.target.connection,batch:randomUUID(),subscription:randomUUID(),posts:[post]};
  inbox.ingest({...packet,baseline:true,after:0,next:1},Date.now(),routes.select);
  routes.flush();
  expect(admissions).toHaveLength(0);
  expect(observe).not.toHaveBeenCalled();
});
it.each(['access','version','session'])('rechecks %s when a queued run receives a slot',reason=>{
  connect();publish('one');receive();
  const admission = admissions[0]!;
  expect(admission.canStart?.()).toBe(true);
  if (reason==='access') connect();
  else if (reason==='session') account.sessionId=()=> 'changed';
  else db.graphs.apply('one',revisionOf(catalog.get('one').published!),'inactive');
  expect(admission.canStart?.()).toBe(false);
  expect(inbox.outbox.pending()).toEqual([]);
});
it('discards offline destinations once access is revoked and never replays old posts into a new publication',()=>{
  connect();publish('one');blocked=true;receive();
  connect();blocked=false;publish('two');routes.flush();
  expect(admissions).toHaveLength(0);
  expect(inbox.events.destinations()).toEqual([]);
});
