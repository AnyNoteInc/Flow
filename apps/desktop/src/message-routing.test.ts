import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { createWatcher } from '@flow/watch';
import { replyWaits } from './reply-wait';
import { sampleArea, commPage, sampleReply } from '@flow/integrations';
import { communicationGraph, summaryGraph, workflowDocument, type CommChannel, type CommPost } from '@flow/shared';
import type { RunAdmission } from '@flow/engine';
import { workflowCatalog, type WorkflowCatalog } from './workflow-catalog';
import { publicationService, revisionOf } from './publication';
import { summaryFixture, testedProfiles } from './summary';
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
function publish(id:string,channel:CommChannel='mattermost',before?:()=>void,delivery=false) {
  const graph = delivery ? communicationGraph(id,'billing-api',sampleArea(channel).trigger) : workflowDocument.parse({...summaryGraph(id,'billing-api','billing'),schemaVersion:2,trigger:sampleArea(channel).trigger});
  const service = publicationService(catalog,{validate:fixtures.validate,profiles:graph=>testedProfiles(graph),checked:input=>db.graphs.tested(id,input.version)},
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

function pauseDelivery() {
  connect();publish('reply','mattermost',undefined,true);receive();
  const run=db.runs.claim(1,['reply'])!;
  const event=routes.forStep(run);
  db.runs.bind(run.id,'17','webhook');
  db.runs.complete(db.runs.begin(run.id,'dispatch').id);
  db.runs.complete(db.runs.begin(run.id,'agent','question').id);
  const step=db.runs.begin(run.id,'communicate','outgoing');
  db.runs.wait(run.id);
  const request=(node='outgoing',execution='17',id=event.id)=>
    inbox.stepDraft(run.id,node,step.id,execution,id,'Когда вернёмся к вопросу?');
  return {run,event,step,request};
}
it('binds a re-entered request to the approved target, waiting execution, step and original event',()=>{
  const {request,step,run,event}=pauseDelivery();
  expect(()=>request('other')).toThrow();
  expect(()=>request('outgoing','18')).toThrow();
  expect(()=>request('outgoing','17',randomUUID())).toThrow();
  const item=request();
  expect(item.id).toBe(event.thread);
  expect(item.runId).toBe(run.id);
  expect(request()).toEqual(item);
  expect(()=>db.runs.confirmMessage(run.id,step.id,randomUUID())).toThrow();
  const edited=inbox.decide({id:item.id,digest:item.digest,version:item.version,decision:'edit',text:'Подскажите время.'},()=>true);
  expect(request()).toEqual(edited);
  const {operation}=inbox.decide({id:item.id,digest:edited.digest,version:edited.version,decision:'approve'},()=>true);
  const delivery=inbox.outbox.claim(operation!,()=>true)!;
  expect(delivery.job.text).toBe(edited.draft);
  expect(()=>db.runs.confirmMessage(run.id,step.id,operation!)).toThrow();
  inbox.outbox.settle(operation!,{operation:operation!,digest:edited.digest,target:edited.target,message:'receipt',at:Date.now()});
  expect(()=>db.runs.confirmMessage(run.id,randomUUID(),operation!)).toThrow();
  expect(db.runs.confirmMessage(run.id,step.id,operation!).status).toBe('completed');
  expect(()=>db.runs.confirmMessage(run.id,step.id,operation!)).toThrow();
  expect(inbox.outbox.pending()).toEqual([]);
});
it('never replaces a manual edit and withdraws a non-delivered step on crash',()=>{
  const {event,request,run}=pauseDelivery();
  const item=inbox.get(event.thread);
  inbox.analyzed(item,{group:'manual',reason:'Вопрос',urgent:false});
  const {id,digest,version}=inbox.get(item.id);
  const next=inbox.decide({id,digest,version,decision:'edit',text:'Напишу сам.'},()=>true);
  expect(()=>request()).toThrow();
  db.runs.finish(run.id,'interrupted');
  expect(inbox.get(id)).toEqual(next);
});
it('invalidates a pending operation when the execution is lost',()=>{
  const {request,run}=pauseDelivery();
  const {id,digest,version}=request();
  inbox.decide({id,digest,version,decision:'approve'},()=>true);
  db.runs.finish(run.id,'interrupted');
  expect(inbox.expireSteps()).toBe(1);
  expect(inbox.expireSteps()).toBe(0);
  expect(inbox.get(id).status).toBe('review');
  expect(inbox.outbox.pending()).toHaveLength(0);
});

it('detaches a lost workflow after late confirmation, preserving the human review of the newer question',()=>{
  const {request,run}=pauseDelivery();
  const {id,digest,version,target}=request();
  const operation=inbox.decide({id,digest,version,decision:'approve'},()=>true).operation!;
  inbox.outbox.claim(operation,()=>true);
  inbox.outbox.settle(operation,'unknown');
  const {post}=sampleArea('mattermost');
  const after=inbox.cursor(target);
  inbox.ingest({channel:target.channel,connection:target.connection,after,next:after+1,subscription:randomUUID(),
    baseline:false,batch:randomUUID(),posts:[{...post,externalId:'another',at:post.at+4000,text:'Какие сроки?'}]});
  db.runs.finish(run.id,'interrupted');
  expect(inbox.expireSteps()).toBe(0);
  inbox.outbox.settle(operation,{operation,digest,target,message:'ack',at:Date.now()});
  expect(inbox.expireSteps()).toBe(1);
  const latest=inbox.get(id);
  expect(latest.runId).toBeUndefined();
  expect(latest.status).toBe('review');
  expect(latest.excerpt).toBe('Какие сроки?');
  expect(latest.posts.filter(p=>p.self)).toHaveLength(1);
  const saved=inbox.decide({id,digest:latest.digest,version:latest.version,decision:'edit',text:'Уточню.'},()=>true);
  expect(saved.draft).toBe('Уточню.');
  expect(inbox.outbox.pending()).toEqual([]);
});

it.each(['reply','timeout','cancel','revoked'])('binds a reply received before registration and settles once (%s)',async outcome=>{
  const {request,run,step}=pauseDelivery();
  const {id,digest,version,target}=request();
  const {operation}=inbox.decide({id,digest,version,decision:'approve'},()=>true);
  inbox.outbox.claim(operation!,()=>true);
  const sent=inbox.outbox.settle(operation!,{operation:operation!,digest,target,message:'receipt',at:Date.now()});
  db.runs.confirmMessage(run.id,step.id,operation!);
  const binding=inbox.stepFor(run.id)!;
  expect(binding.operation).toBe(operation);
  const cancel=vi.fn((id:string)=>{const result=db.runs.finish(id,'cancelled');if (result) waits.changed(result.run);});
  let instant=Date.now();
  const resumeWait=vi.fn((ref:{runId:string;stepId:string},result:'reply'|'timeout')=>{
    db.runs.resolveWait(ref.runId,ref.stepId,result);
  });
  const engine=createWatcher({store:db.watches,now:()=>instant,current:account.owner,
    limits:()=>({maximum:6,semantic:true,days:14}),permitted:()=>true,
    failed:vi.fn(),check:vi.fn(),sensitive:()=>false,notify(user,hit){if (user && hit) waits.received(user,hit);}});
  const waits=replyWaits(db.runs,{resumeWait,cancel},engine,account.owner,vi.fn(),db);
  try {
    waits.changed(db.runs.get(run.id));
    const inbound=sampleReply(sent)!;
    if (outcome!=='timeout') {
      // A delayed notification whose post predates the delivery cannot win.
      inbox.receive(sent,{...inbound,externalId:'late-old',at:sent.receipt!.at-1});
      inbox.receive(inbox.get(id),inbound);
      routes.flush();
      expect(inbox.events.notices()).toEqual([]);
      expect(inbox.events.notices(binding.cursor!,id)).toHaveLength(2);
    }
    const active=db.runs.claim(1,['reply'])!;
    const previous=db.runs.detail(run.id).steps;
    const pending=db.runs.begin(run.id,'wait','response');
    const node={id:'response',name:'Ответ',type:'awaitReply' as const,position:[0,0] as [number,number],parameters:{timeoutSeconds:60}};
    const ctx={run:active,previous,signal:new AbortController().signal,
      request:{runId:run.id,kind:'wait' as const,nodeId:node.id,executionId:'17'}};
    expect(()=>waits.register({...ctx,request:{...ctx.request,executionId:'18'}},node)).toThrow();
    expect(()=>waits.register({...ctx,previous:previous.slice(0,-1)},node)).toThrow();
    waits.register(ctx,node);
    expect(()=>waits.register(ctx,node)).toThrow();
    const [watch]=engine.list(owner);
    expect(inbox.stepFor(run.id)?.watch).toBe(watch!.id);
    instant=Date.parse(watch!.expiresAt);
    engine.tick();
    if (outcome==='timeout') {
      inbox.receive(sent,inbound);
      engine.message(owner,inbox.events.notices(binding.cursor!,id)[0]!);
    }
    const [hit]=engine.hits(owner);
    expect(hit!.expired).toBe(outcome==='timeout');
    expect(db.notices.list(owner)).toEqual([]);
    expect(resumeWait).not.toHaveBeenCalled();
    db.runs.wait(run.id);
    waits.changed(db.runs.get(run.id));
    if (outcome==='cancel') cancel(run.id);
    await Promise.resolve();
    waits.received(owner,hit!);
    if (outcome==='cancel') {
      expect(resumeWait).not.toHaveBeenCalled();
      expect(db.runs.get(run.id).status).toBe('cancelled');
      return;
    }
    const response=outcome==='timeout'?'timeout':'reply';
    expect(resumeWait).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({stepId:pending.id,runId:run.id}),response);
    const resumed=db.runs.claim(1,['reply'])!;
    const final={...ctx,previous:db.runs.detail(run.id).steps,run:resumed,request:{...ctx.request,kind:'compose' as const,
      nodeId:'result',response:response as 'timeout'|'reply'}};
    db.runs.begin(run.id,'compose','result');
    expect(()=>waits.response({...final,request:{...final.request,executionId:'18'}})).toThrow();
    if (outcome==='revoked') {
      connect();
      expect(()=>waits.response(final)).toThrow();
    } else {
      const value=waits.response(final);
      expect(value.operation).toBe(operation);
      expect(value.post).toEqual(outcome==='timeout'?undefined:inbound);
    }
  } finally {await engine.close();}
});

it('scopes the run, queue totals and periods by owner and connection revision before pagination',()=>{
  const {run,event}=pauseDelivery();
  const granted={...inbox.access(event.post.target),owner};
  expect(db.runs.list([granted]).map(r=>r.id)).toEqual([run.id]);
  expect(db.runs.visible(run.id,[granted])).toBe(true);
  expect(db.runs.overview(undefined,[granted]).totals.waiting).toBe(1);
  for (const grants of [[],[{...granted,enabled:false}],[{...granted,connection:'other'}],[{...granted,owner:'b'.repeat(64)}],
    [{...granted,revision:granted.revision+1}]]) {
    expect(db.runs.visible(run.id,grants)).toBe(false);
    expect(db.runs.list(grants)).toEqual([]);
    expect(db.runs.recent({},grants)).toEqual([]);
    expect(db.runs.overview(undefined,grants)).toMatchObject({runs:[],periods:[],totals:{waiting:0}});
  }
  expect(db.runs.overview().totals.waiting).toBe(1);
});

it('revoking another connection leaves the approved source intact, while revoking its own grant stops it',()=>{
  connect('mail');
  publish('deadline','mail',undefined,true);
  const post=sampleArea('mail').post;
  const expected=routes.select(post);
  expect(expected).toHaveLength(1);
  connect('mattermost');
  const other=sampleArea('mattermost').post;
  inbox.configure({...inbox.access(other.target),enabled:false,allowReply:false});
  expect(routes.select(post)).toEqual(expected);
  inbox.configure({...inbox.access(post.target),enabled:false,allowReply:false});
  expect(routes.select(post)).toEqual([]);
  connect('mail');
  expect(routes.select(post)).toEqual([]);
});
