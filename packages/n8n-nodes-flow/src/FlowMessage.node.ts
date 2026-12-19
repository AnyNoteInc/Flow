import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { runId } from '@flow/shared';
import { description,route,step } from './client.js';

export class FlowMessage implements INodeType {
  description: INodeTypeDescription = {
    ...description('flowMessage','Связь','Передать ответ на рассмотрение и дождаться квитанции',[
      ['communicate','Запросить одобрение'],['preview','Проверить без отправки'],
    ]),
    webhooks: [{name:'default',httpMethod:'POST',responseMode:'onReceived',path:'',restartWebhook:true,isFullPath:true}],
  };
  async execute(this:IExecuteFunctions) {
    const operation = this.getNodeParameter('operation',0);
    if (operation === 'preview') return route(await step(this,['communicate'],undefined,true));
    if (operation !== 'communicate') throw new Error('Unsupported communication step');
    const url = this.evaluateExpression('{{ $execution.resumeUrl }}',0);
    if (typeof url !== 'string') throw new Error('Missing resume endpoint');
    await step(this,['communicate'],url);
    await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'),{acceptsResumeRequest:true});
    return [[]];
  }
  async webhook(this:IWebhookFunctions) {
    const raw = this.getBodyData();
    if (Object.keys(raw).length !== 1) throw new Error('Invalid receipt');
    const body = {runId:runId.parse(raw.runId)};
    return {workflowData:[[{json:body}]],webhookResponse:{resumed:true}};
  }
}
