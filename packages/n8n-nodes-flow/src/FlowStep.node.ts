import type { IExecuteFunctions, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { runId } from '@flow/shared';
import { description, inApplication, route, step } from './client.js';

export class FlowStep implements INodeType {
  description: INodeTypeDescription = { ...description('flowStep', 'Шаг процесса', 'Согласованная с ядром операция',
    [['verify', 'Проверить интерфейс'], ['decision', 'Получить решение'],
      ['publish', 'Подготовить MR'], ['draft', 'Подготовить ответ'], ['collect', 'Получить данные'],
      ['agent', 'Запустить тред'], ['compose', 'Собрать сообщение']], 3), outputNames: ['Далее', 'На доработку', 'Отклонено'],
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: '', restartWebhook: true, isFullPath: true }] };
  async execute(this: IExecuteFunctions) {
    // S8-06: an agent may have asked for a call on a server that waits for the person: the execution then waits as well.
    const url = this.getNodeParameter('operation', 0) === 'agent' && inApplication() ? this.evaluateExpression('{{ $execution.resumeUrl }}', 0) : undefined;
    const result = await step(this, ['verify', 'decision', 'publish', 'draft', 'collect', 'agent', 'compose'], typeof url === 'string' ? url : undefined);
    if (result.outcome === 'waiting') await this.putExecutionToWait(new Date('2999-12-31T00:00:00Z'), { acceptsResumeRequest: true });
    return route(result, 3);
  }
  async webhook(this: IWebhookFunctions) {
    const id = runId.parse(this.getBodyData().runId);
    return { workflowData: route({ runId: id, outcome: 'next' }, 3), webhookResponse: { resumed: true } };
  }
}
