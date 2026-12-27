import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { MessageNotice, Storage } from '@flow/db';
import { noticeBot,recordedNoticeTarget,recordedArea } from '@flow/integrations';
import { incomingEvent, messageBinding, sameRevision, type CommChannel, type CommPost, type MessageBinding,
  type MessageTrigger, type RunSummary, type WorkflowTestReport, type WorkflowDocument } from '@flow/shared';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowDeployments } from './deployments';
import { sessionRuns } from './session-runs';
import type { CommSession } from './comm-triage';

/** Whether a process may start from this source, and whether a message belongs to it. Recorded areas in the test profile, company ones outside it (S6-17.5c). */
export type MessageAreas = (trigger:MessageTrigger,post?:CommPost)=>boolean;
type Deploy = Pick<WorkflowDeployments,'enqueue'|'state'>;
type Context = { db:Storage; sessions?:ReturnType<typeof sessionRuns>; account:CommSession; catalog:WorkflowCatalog; deploy:Deploy;
  connected:(channel:CommChannel)=>boolean; checked?:(report:WorkflowTestReport)=>boolean; observe?:(event:MessageNotice,owner:string)=>void; area?:MessageAreas };

export function messageGrant(db:Storage,account:CommSession,graph:WorkflowDocument,area?:MessageAreas) {
  const owner = account.owner(), {trigger} = graph;
  if (trigger.kind !== 'message' || !owner || !account.sessionId() ||
      !(db.runs.mode === 'replay' ? recordedArea(trigger) : area?.(trigger))) throw new Error('Missing subscription');
  const access = db.comms(owner).access({channel:trigger.source,connection:trigger.connection});
  if (!access.enabled) throw new Error('Missing message access');
  const step = graph.nodes.find(n=>n.type==='communicate');
  const recipient = step?.parameters.target==='notice' ? db.comms(owner).access(noticeBot) : access;
  if (step && (!recipient.enabled || !recipient.allowReply ||
      step.parameters.target==='notice' && (db.runs.mode !== 'replay' || !recordedNoticeTarget(step.parameters)))) throw new Error('Missing response access');
  return createHash('sha256').update(JSON.stringify([owner,db.runs.mode,access,trigger,...step?[recipient]:[]])).digest('hex');
}

export function messageRouting({db,account,catalog,deploy,connected,checked,observe,area,sessions=sessionRuns()}:Context) {
  const covers:MessageAreas = (trigger,post)=>db.runs.mode === 'replay' ? recordedArea(trigger,post) : !!area?.(trigger,post);
  function active(workflowId:string,post:CommPost) {
    try {
      const approval = db.publications.latest(workflowId);
      if (approval?.stage !== 'applied') return;
      const {content,id} = approval.card;
      const {trigger,project,version,commGrant} = content, {rights} = approval;
      if (content.action !== 'publish' || trigger.kind !== 'message' || trigger.source !== post.target.channel ||
          trigger.connection !== post.target.connection || !covers(trigger,post)) return;
      const {applied,published,conflict} = catalog.get(workflowId);
      if (conflict || !published || applied?.status !== 'active' || !sameRevision(version,applied) ||
          !sameRevision(version,published) || !isDeepStrictEqual(trigger,published.graph.trigger) ||
          published.graph.nodes.some(n=>n.type==='communicate') && checked && (!content.report || !checked(content.report)) ||
          published.graph.project !== project || rights !== db.publications.rights(workflowId,version.revision) ||
          commGrant !== messageGrant(db,account,published.graph,area)) return;
      return messageBinding.parse({kind:'message',workflowId,version,project,trigger,activation:id,grant:commGrant,rights});
    } catch { return; }
  }
  function select(post:CommPost):MessageBinding[] {
    if (post.self || !['mention','message'].includes(post.kind) || !connected(post.target.channel)) return [];
    return db.publications.workflows().flatMap(workflow=>{
      const binding = active(workflow,post);
      return binding ? [binding] : [];
    });
  }
  function accessible(owner:string,id:string) {
    if (owner !== account.owner() || !account.sessionId()) return;
    const store = db.comms(owner), notice = store.events.read(id);
    if (!notice || !connected(notice.post.target.channel)) return;
    const permission = store.access(notice.post.target);
    if (permission.enabled && permission.revision === notice.revision) return notice;
  }
  function current(owner:string,id:string,binding:MessageBinding) {
    const notice = accessible(owner,id);
    if (notice && isDeepStrictEqual(binding,active(binding.workflowId,notice.post))) return notice;
  }
  function metadata({trigger,project}:MessageBinding,{id,post}:MessageNotice) {
    return incomingEvent.parse({source:trigger.source,eventType:'message',externalId:id,key:'message.'+id,
      project,title:'Новое сообщение',time:new Date(post.at).toISOString()});
  }
  function flush() {
    const owner = account.owner();
    if (!owner || !account.sessionId()) return;
    const store = db.comms(owner);
    // The observer and every workflow have independent checkpoints. An engine
    // outage or full queue cannot block delivery to a watch (or vice versa).
    if (observe) for (const id of store.events.notices()) {
      try {
        const message = store.events.read(id);
        if (message && !connected(message.post.target.channel)) continue;
        const event = accessible(owner,id);
        if (event) observe(event,owner);
        store.events.observed(id);
      } catch { continue; }
    }
    for (const {id,run,binding} of store.events.destinations()) {
      const { workflowId,version,trigger } = binding;
      try {
        if (db.runs.find(run)) { db.routing.delivered(run); continue; }
        if (!connected(trigger.source)) continue;
        const status = deploy.state(workflowId);
        if (status === 'offline' || status === 'applying') continue;
        const notice = current(owner,id,binding);
        if (notice) {
          if (status === 'ready') {
            const event = metadata(binding,notice);
            const session = account.sessionId();
            const held = () => session === account.sessionId() && owner === account.owner() ? owner : undefined;
            sessions.start(run,held,valid=>deploy.enqueue(workflowId,version,event,0,{id:run,sourceEventId:id,
              canStart:()=>valid() && !!current(owner,id,binding) && deploy.state(workflowId)==='ready'}).run.id);
          }
        }
        db.routing.delivered(run);
      } catch { continue; }
    }
  }
  function resolve(run:RunSummary) {
    const owner = account.owner();
    if (!owner || sessions.owner(run.id) !== owner || !run.version) throw new Error('Inactive message run');
    const destination = db.comms(owner).events.destinations(run.id)[0];
    if (!destination || destination.binding.workflowId !== run.workflowId || !sameRevision(run.version,destination.binding.version) ||
        run.event.source !== destination.binding.trigger.source || run.event.externalId !== destination.id ||
        run.event.key !== 'message.'+destination.id) throw new Error('No message binding');
    const notice = current(owner,destination.id,destination.binding);
    if (!notice || !isDeepStrictEqual(run.event,metadata(destination.binding,notice))) throw new Error('Revoked message');
    return notice;
  }
  function forStep(run:RunSummary) {
    if (run.status !== 'running') throw new Error('Inactive step');
    return resolve(run);
  }
  function permitted(run:RunSummary) {
    try { return !!resolve(run); } catch { return false; }
  }
  return {select,flush,forStep,permitted};
}
export type MessageRouting = ReturnType<typeof messageRouting>;
