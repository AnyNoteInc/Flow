import {randomUUID} from 'node:crypto';
import {it,expect,vi} from 'vitest';
import {createRedactor} from '@flow/logging';
import {defaultPresets,communicationGraph, workflowDocument, type GraphAgentTask} from '@flow/shared';
import {sampleArea} from '@flow/integrations';
import {communicationPlan} from './comm-workflow';
import {summaryFixture} from './summary';

const {post,trigger}=sampleArea('mattermost');
const graph=communicationGraph('example','billing-api',trigger);
const signal=new AbortController().signal;

it.each(['before','escaped','between'])('checks protected values before storage and after decoding (%s)',async phase=>{
  const redactor=createRedactor();
  const marker='secret-marker-q7';
  const agent=vi.fn(async({model}:GraphAgentTask)=>({model,threadId:randomUUID(),
    report:phase==='escaped'?'"\\u0073ecret-marker-q7"':JSON.stringify(marker)}));
  const plan=communicationPlan(graph,agent,undefined,redactor);
  if (phase==='before') redactor.protect(post.text);
  if (phase==='escaped') redactor.protect(marker);
  const result=plan.apply(graph.nodes[0]!,signal,post);
  if (phase==='between') {
    await result;
    redactor.protect(marker);
    await expect(plan.apply(graph.nodes[1]!,signal,post)).rejects.toThrow();
  } else await expect(result).rejects.toThrow();
  if (phase==='before') expect(agent).not.toHaveBeenCalled();
  expect(plan.result).toThrow();
});

it('keeps the original message out of the service notice and checks versions and the exact bot scope',async()=>{
  const params={target:'notice',connection:'mm-notices',room:'pay-dev'} as const;
  const delivery=communicationGraph('example','billing-api',trigger,params);
  const agent=vi.fn(async({model}:GraphAgentTask)=>({model,threadId:randomUUID(),report:'"Когда будет готово?"'}));
  const plan=communicationPlan(delivery,agent,undefined,createRedactor());
  await plan.apply(delivery.nodes[0]!,signal,post);
  const [task]=agent.mock.calls[0]!;
  expect(task.input).not.toContain(post.text);
  expect(task.binding).toBeUndefined();
  expect(task.context).toBeUndefined();
  expect(workflowDocument.safeParse({...delivery,schemaVersion:1}).success).toBe(false);
  expect(workflowDocument.safeParse({...delivery,trigger:{kind:'manual'}}).success).toBe(false);
  expect(workflowDocument.safeParse({...delivery,nodes:[delivery.nodes[0],
    {...delivery.nodes[1],parameters:{target:'origin',recipient:'forged'}}]}).success).toBe(false);
  const validation=summaryFixture('a'.repeat(64));
  expect(validation.validate(delivery).ok).toBe(true);
  expect(validation.validate(communicationGraph('example','billing-api',trigger,{...params,room:'other'})).ok).toBe(false);
});

it('uses the verified analyst configuration without creating a job or granting tools',async()=>{
  const agent=vi.fn(async({model}:GraphAgentTask)=>({model,threadId:randomUUID(),report:'"Что со сроками?"'}));
  const profile={...defaultPresets,analyst:{model:'fast',effort:'low',instruction:'brief'} as const};
  const plan=communicationPlan(graph,agent,profile,createRedactor());
  await plan.apply(graph.nodes[0]!,signal,post);
  expect(agent.mock.calls[0]).toHaveLength(2);
  expect(agent.mock.calls[0]?.[0]).toMatchObject(profile.analyst);
  expect(agent.mock.calls[0]?.[0].context).toBeUndefined();
  expect(agent.mock.calls[0]?.[0].binding).toBeUndefined();
});
