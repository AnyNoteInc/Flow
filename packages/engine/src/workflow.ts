import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { workflowFile, type GraphRevision, type WorkflowId } from '@flow/shared';
import type { N8nApi } from './api.js';

export interface InstalledWorkflow {
  name: WorkflowId;
  id: string;
  path: string;
  version?: GraphRevision;
  canStart?: () => boolean;
  approvalSteps?: readonly number[];
}
const engineWorkflowId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const published = z.object({ id: engineWorkflowId, active: z.boolean() });

export function webhookNodes(path: string) {
  return [
    { id: randomUUID(), name: 'Запуск', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0],
      webhookId: randomUUID(), parameters: { httpMethod: 'POST', path, responseMode: 'responseNode' } },
    { id: randomUUID(), name: 'Номер прогона', type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.4,
      position: [200, 0], parameters: { respondWith: 'json', responseBody: '={{ { executionId: $execution.id } }}' } },
  ];
}
export const edge = (name: string) => ({ main: [[{ node: name, type: 'main', index: 0 }]] });

// Only built-in, audited graphs are installed for an isolated rehearsal. A user draft
// is never published by creating or editing a file.
export async function installWorkflow(api: N8nApi, name: WorkflowId, definition: unknown): Promise<InstalledWorkflow> {
  const graph = workflowFile.parse(definition);
  const incoming = graph.nodes.filter(node => node.type === 'n8n-nodes-base.webhook');
  const trigger = z.object({ parameters: z.object({
    httpMethod: z.literal('POST'), responseMode: z.literal('responseNode'),
    path: z.string().regex(/^flow-[a-z0-9-]{1,80}$/),
  }) }).parse(incoming.length === 1 ? incoming[0] : undefined);
  // Each connection gets a private trigger. An active copy from a crashed
  // process must never take over or prevent registration after recovery.
  trigger.parameters.path = 'flow-' + name + '-' + randomUUID();
  incoming[0]!.parameters = trigger.parameters;
  incoming[0]!.webhookId = randomUUID();
  const result = published.parse(await api.request('POST', 'workflows', graph));
  const active = published.parse(await api.request('POST', 'workflows/' + result.id + '/activate', {}));
  if (result.id !== active.id || !active.active) throw new Error('Workflow activation failed');
  return { name, id: active.id, path: trigger.parameters.path };
}
export function installCheck(api: N8nApi) {
  return installWorkflow(api, 'engine-check', {
    name: 'Проверка движка',
    nodes: [...webhookNodes('flow-check-' + randomUUID()),
      { id: randomUUID(), name: 'Готово', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [400, 0], parameters: {} }],
    connections: { 'Запуск': edge('Номер прогона'), 'Номер прогона': edge('Готово') },
    settings: { executionOrder: 'v1' },
  });
}
