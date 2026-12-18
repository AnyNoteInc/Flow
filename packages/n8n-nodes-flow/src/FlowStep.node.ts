import type { IExecuteFunctions, INodeType } from 'n8n-workflow';
import { description, route, step } from './client.js';

export class FlowStep implements INodeType {
  description = { ...description('flowStep', 'Шаг процесса', 'Согласованная с ядром операция',
    [['verify', 'Проверить интерфейс'], ['decision', 'Получить решение'],
      ['publish', 'Подготовить MR'], ['draft', 'Подготовить ответ'], ['collect', 'Получить данные'],
      ['agent', 'Запустить тред'], ['compose', 'Собрать сообщение']], 3), outputNames: ['Далее', 'На доработку', 'Отклонено'] };
  async execute(this: IExecuteFunctions) {
    return route(await step(this, ['verify', 'decision', 'publish', 'draft', 'collect', 'agent', 'compose']), 3);
  }
}
