import type { IExecuteFunctions, INodeType } from 'n8n-workflow';
import { description, route, step } from './client.js';

export class FlowAgent implements INodeType {
  description = { ...description('flowAgent', 'Агент', 'Отдельный тред Codex без памяти личного чата',
    [['develop', 'Разработчик'], ['review', 'Ревьюер']], 2), outputNames: ['Далее', 'На доработку'] };
  async execute(this: IExecuteFunctions) {
    return route(await step(this, ['develop', 'review']), 2);
  }
}
