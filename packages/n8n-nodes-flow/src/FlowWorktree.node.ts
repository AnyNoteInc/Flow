import type { IExecuteFunctions, INodeType } from 'n8n-workflow';
import { description, route, step } from './client.js';

export class FlowWorktree implements INodeType {
  description = description('flowWorktree', 'Рабочая копия', 'Изолированная копия Git для этого прогона',
    [['checkout', 'Создать'], ['cleanup', 'Удалить']]);
  async execute(this: IExecuteFunctions) {
    return route(await step(this, ['checkout', 'cleanup']));
  }
}
