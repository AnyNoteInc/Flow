import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { runId } from '@flow/shared';
import { description, route, step } from './client.js';

export class FlowApproval implements INodeType {
  description: INodeTypeDescription = {
    ...description('flowApproval', 'Одобрение', 'Остановиться до решения во «Входящих»', [
      ['approval', 'Одобрить изменения'], ['permission', 'Разрешить доступ к браузеру'],
    ]),
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '',
      restartWebhook: true, isFullPath: true }],
  };
  async execute(this: IExecuteFunctions) {
    const url = this.evaluateExpression('{{ $execution.resumeUrl }}', 0);
    if (typeof url !== 'string') throw new Error('No resume URL');
    const operation = this.getNodeParameter('operation', 0, 'approval');
    if (operation !== 'approval' && operation !== 'permission') throw new Error('Invalid approval type');
    const result = await step(this, [operation], url);
    if (operation === 'permission' && result.outcome === 'skipped') return route(result);
    await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'), { acceptsResumeRequest: true });
    return route(result);
  }
  async webhook(this: IWebhookFunctions) {
    const id = runId.parse(this.getBodyData().runId);
    return { workflowData: [[{ json: { runId: id } }]], webhookResponse: { resumed: true } };
  }
}
