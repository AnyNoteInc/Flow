import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { runId } from '@flow/shared';
import { description, route, step } from './client.js';

// S7-09: the core opens the page, runs the agent in the built-in browser and wakes this execution when the step is done.
// The site, the task and the sign-in live in the graph of the process, not in n8n.
export class FlowBrowser implements INodeType {
  description: INodeTypeDescription = {
    ...description('flowBrowser', 'Браузер', 'Выполнить задачу на сайте во встроенном браузере',
      [['browser', 'Работать в браузере'], ['preview', 'Пробный шаг']]),
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '',
      restartWebhook: true, isFullPath: true }],
  };
  async execute(this: IExecuteFunctions) {
    const mode = this.getNodeParameter('operation', 0);
    if (mode === 'preview') return route(await step(this, ['browser'], undefined, true));
    if (mode !== 'browser') throw new Error('Unknown browser mode');
    const url = this.evaluateExpression('{{ $execution.resumeUrl }}', 0);
    if (typeof url !== 'string') throw new Error('Missing resume endpoint');
    const result = await step(this, ['browser'], url);
    // The core owns the deadline of every card of the step. n8n must not race it with a separate wake-up.
    await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'), { acceptsResumeRequest: true });
    return route(result);
  }
  async webhook(this: IWebhookFunctions) {
    const id = runId.parse(this.getBodyData().runId);
    return { workflowData: [[{ json: { runId: id } }]], webhookResponse: { resumed: true } };
  }
}
