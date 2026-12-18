import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { runId } from '@flow/shared';
import { description, route, step } from './client.js';

export class FlowApproval implements INodeType {
  description: INodeTypeDescription = {
    ...description('flowApproval', 'Одобрение', 'Остановиться до решения во «Входящих»'),
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '',
      restartWebhook: true, isFullPath: true }],
  };
  async execute(this: IExecuteFunctions) {
    const url = this.evaluateExpression('{{ $execution.resumeUrl }}', 0);
    if (typeof url !== 'string') throw new Error('No resume URL');
    const result = await step(this, ['approval'], url);
    await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'), { acceptsResumeRequest: true });
    return route(result);
  }
  async webhook(this: IWebhookFunctions) {
    const id = runId.parse(this.getBodyData().runId);
    return { workflowData: [[{ json: { runId: id } }]], webhookResponse: { resumed: true } };
  }
}
