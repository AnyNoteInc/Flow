import type { Redactor } from '@flow/logging';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { noticeRequest, recordedArea, sampleArea } from '@flow/integrations';
import type { Storage, MessageNotice } from '@flow/db';
import type { RunQueue, StepContext } from '@flow/engine';
import { commText, graphAgentAnswer, graphAgentTask, sameRevision, type CommDetail, type CommPost, type GraphNode,
  type Presets, type RunSummary, type WorkflowDocument } from '@flow/shared';
import { manualByRule, noExternalLink } from './comm-answers';
import type { CommSession } from './comm-triage';
import type { MessageRouting } from './message-routing';
import { TestFailure, testedProfiles, type GraphAgent } from './summary';

export function communicationPlan(graph:WorkflowDocument,agent:GraphAgent,presets?:Presets,guard?:Redactor) {
  const send = graph.nodes.find(n=>n.type==='communicate');
  if (!send || graph.trigger.kind!=='message') throw new TestFailure('forbidden');
  if (!guard) throw new TestFailure('unavailable');
  const redactor=guard;
  const trigger = graph.trigger;
  const notice = send.parameters.target==='notice';
  let draft:string|undefined;
  let requested=false;
  async function apply(node:GraphNode,signal:AbortSignal,source?:CommPost) {
    signal.throwIfAborted();
    if (node.type==='agent' && node.parameters.role==='analyst' && !draft) {
      const post = source ?? sampleArea(trigger.source).post;
      if (redactor.containsSecret(post.text) || !recordedArea(trigger,post)) throw new TestFailure('missingFixture');
      const profile = testedProfiles(graph,presets)[0]!;
      const body = notice ? 'Нужно запросить срок в канале проекта.' : post.text.slice(0,450);
      const input = JSON.stringify({task:'requestDate',channel:notice?'notice':trigger.source,message:body});
      if (redactor.containsSecret(input)) throw new TestFailure('forbidden');
      const task = graphAgentTask.parse({...node.parameters,model:profile.model,effort:profile.effort,instruction:profile.instruction,
        threadId:randomUUID(),input});
      // This short untrusted-input turn has no process job, tools, memory or code profile.
      const answer = graphAgentAnswer.parse(await agent(task,signal));
      signal.throwIfAborted();
      if (redactor.containsSecret(answer.report)) throw new TestFailure('forbidden');
      const text = commText.parse(JSON.parse(answer.report));
      if (answer.model!==task.model || redactor.containsSecret(text) || !noExternalLink(text)) throw new TestFailure('agent');
      draft=text;
      return {model:answer.model,threadId:answer.threadId,summary:'Подготовлен вопрос о сроке'};
    }
    if (node.type!=='communicate' || !draft || redactor.containsSecret(draft) || requested) throw new TestFailure('unexpectedStep');
    requested=true;
    return {summary:'Запрошено отдельное решение'};
  }
  function result() {
    if (!requested || !draft) throw new TestFailure('unexpectedStep');
    return {summary:'Вопрос подготовлен. Отправка не выполнялась.',channel:notice?'mattermost':trigger.source,events:1,sent:0 as const};
  }
  return {apply,result,notice,draft:()=>draft};
}

type Options = {db:Storage;redactor:Redactor;account:CommSession;queue:()=>Pick<RunQueue,'resume'|'cancel'>;
  routes:()=>MessageRouting|undefined;changed:()=>void};
type Pending = {owner:string;event:string;step:string;node:string;execution:string;draft:string;notice?:CommPost};
export function communicationRuns({db,redactor,account,queue,routes,changed}:Options) {
  const pending=new Map<string,Pending>();
  function source(ctx:StepContext):MessageNotice {
    const {run,request} = ctx;
    const step = db.runs.activeStep(run.id);
    const owner = account.owner();
    if (!owner || run.id!==request.runId || step?.status!=='running' || step.nodeId!==request.nodeId ||
        step.kind!==request.kind || db.runs.binding(run.id).executionId!==request.executionId ||
        !sameRevision(run.version,db.runs.get(run.id).version)) throw new Error('Inactive step');
    const incoming = routes()?.forStep(run);
    const store = db.comms(owner);
    if (!incoming || manualByRule(store.get(incoming.thread),store.policy.plan().rules)) throw new Error('Manual review required');
    return incoming;
  }
  function request(ctx:StepContext,plan:ReturnType<typeof communicationPlan>) {
    const event=source(ctx);
    const {run,request}=ctx;
    const draft=plan.draft();
    if (request.kind!=='communicate' || !request.nodeId || !draft) throw new Error('Not a delivery');
    const binding:Pending = {owner:account.owner()!,event:event.id,execution:request.executionId,step:db.runs.activeStep(run.id)!.id,
      node:request.nodeId,draft,notice:plan.notice ? noticeRequest(run.id,event.receivedAt) : undefined};
    if (pending.has(run.id) && !isDeepStrictEqual(pending.get(run.id),binding)) throw new Error('Duplicate delivery');
    pending.set(run.id,binding);
  }
  function valid(item:CommDetail) {
    const run=item.runId;
    if (!run) return !(item.target.channel==='mattermost' && item.target.sender==='bot');
    if (item.target.channel==='mattermost' && item.target.root.startsWith('mr-')) return true;
    const job = pending.get(run);
    if (!job || job.owner!==account.owner()) return false;
    const store=db.comms(job.owner), binding=store.stepFor(run),step=db.runs.activeStep(run);
    const summary=db.runs.get(run);
    return !!binding && summary.status==='waiting' && !!routes()?.permitted(summary) &&
      binding.id===item.id && binding.source===item.source && binding.execution===job.execution &&
      db.runs.binding(run).executionId===job.execution && binding.node===job.node && binding.event===job.event &&
      step?.status==='waiting' && step.kind==='communicate' && step.id===binding.step && step.id===job.step &&
      binding.version===summary.version?.digest;
  }
  function transition(run:RunSummary) {
    const job = pending.get(run.id);
    if (!job) return;
    const store=db.comms(job.owner);
    if (run.finishedAt) {
      pending.delete(run.id);
      if (store.expireSteps()) changed();
      return;
    }
    if (run.status!=='waiting' || db.runs.activeStep(run.id)?.kind!=='communicate') return;
    try {
      if (redactor.containsSecret(job.draft) || !routes()?.permitted(run)) throw new Error('Lost permission');
      store.stepDraft(run.id,job.node,job.step,job.execution,job.event,job.draft,job.notice);
      changed();
    } catch { queueMicrotask(()=>{ if (pending.has(run.id)) queue().cancel(run.id); }); }
  }
  function decided(item:CommDetail) {
    const run=item.runId;
    if (!run || !pending.has(run)) return;
    const job=pending.get(run)!;
    if (item.status==='rejected') queue().cancel(run);
    else if (item.status==='sent' && item.receipt) {
      const op=item.receipt.operation;
      try { queue().resume(run,()=>db.runs.confirmMessage(run,job.step,op)); }
      catch { queue().cancel(run); }
    }
  }
  function reconcile() {
    for (const [id,job] of pending) {
      const store = db.comms(job.owner);
      const request=store.stepFor(id);
      if (!request || db.runs.activeStep(id)?.kind!=='communicate') continue;
      const item=store.get(request.id);
      if (item.runId!==id || item.status!=='sent' && !valid(item)) queue().cancel(id);
    }
  }
  return {source,redactor,request,transition,valid,decided,reconcile};
}
export type CommunicationRuns = ReturnType<typeof communicationRuns>;
