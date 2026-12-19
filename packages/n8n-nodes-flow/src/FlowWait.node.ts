import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { replyPayload } from '@flow/shared';
import { description, step } from './client.js';

function branch(input: unknown) {
  const json = replyPayload.parse(input);
  return json.response === 'reply' ? [[{ json }], []] : [[], [{ json }]];
}

export class FlowWait implements INodeType {
  description: INodeTypeDescription = {
    ...description('flowWait', 'Ожидание ответа', 'Продолжить после ответа в беседе или MR либо по истечении срока',
      [['wait', 'Ждать ответа'], ['preview', 'Пробный ответ']], 2),
    outputNames: ['Ответ', 'Нет ответа'],
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '',
      restartWebhook: true, isFullPath: true }],
  };
  async execute(this: IExecuteFunctions) {
    const mode = this.getNodeParameter('operation', 0);
    if (mode === 'preview') {
      const { runId } = await step(this, ['wait'], undefined, true);
      return branch({ runId, response: 'reply' });
    }
    if (mode !== 'wait') throw new Error('Unknown wait mode');
    const url = this.evaluateExpression('{{ $execution.resumeUrl }}', 0);
    if (typeof url !== 'string') throw new Error('Missing resume endpoint');
    await step(this, ['wait'], url);
    // Flow owns the deadline. n8n must not race it with a separate wake-up.
    await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'), { acceptsResumeRequest: true });
    return [[], []];
  }
  async webhook(this: IWebhookFunctions) {
    return { workflowData: branch(this.getBodyData()), webhookResponse: { resumed: true } };
  }
}
