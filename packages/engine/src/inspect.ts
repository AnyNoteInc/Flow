import { join } from 'node:path';
import { z } from 'zod';
import { stepCatalog, type WorkflowDocument } from '@flow/shared';
import type { N8nApi } from './api.js';
import type { Runtime } from './sidecar.js';
import { draftGraph, withLab } from './lab.js';

const entries = [
  { id: 'letters', label: 'Письма', type: 'CUSTOM.flowStep', operation: 'collect', editable: true },
  { id: 'agent', label: 'Агент Codex', type: 'CUSTOM.flowStep', operation: 'agent', editable: true },
  { id: 'collect', label: 'Сбор ошибок Sentry', type: 'CUSTOM.flowStep', operation: 'collect', editable: true },
  { id: 'draft', label: 'Связь · Черновик', type: 'CUSTOM.flowStep', operation: 'compose', editable: true },
  { id: 'verification', label: 'Проверка', type: 'CUSTOM.flowStep', operation: 'verify', editable: false },
  { id: 'communicate', label: 'Связь · Ответ после одобрения', type: 'CUSTOM.flowMessage', operation: 'communicate', editable: true },
  { id: 'wait', label: 'Ожидание ответа', type: 'CUSTOM.flowWait', operation: 'wait', editable: true },
  { id: 'browser', label: 'Браузер', type: 'CUSTOM.flowBrowser', operation: 'browser', editable: true },
  { id: 'approval', label: 'Одобрение', type: 'CUSTOM.flowApproval', operation: 'approval', editable: false },
  { id: 'worktree', label: 'Рабочая копия Git', type: 'CUSTOM.flowWorktree', operation: 'checkout', editable: false },
  { id: 'webhook', label: 'Входное событие', type: 'n8n-nodes-base.webhook', operation: 'trigger', editable: false },
];
const copy = z.object({ active: z.literal(false), id: z.string().regex(/^[\w-]{1,128}$/), versionId: z.string().min(1) });
const delta = z.object({ success: z.literal(true), nodesModified: z.array(z.unknown()), nodesAdded: z.array(z.unknown()),
  nodesRemoved: z.array(z.unknown()), connectionsAdded: z.array(z.unknown()), connectionsRemoved: z.array(z.unknown()) });

export function graphInspection(home: string, runtime: () => Runtime | undefined) {
  const stop = new AbortController();
  let pending: Promise<unknown> | undefined;
  async function query<T>(signal: AbortSignal, execute: (api: N8nApi) => Promise<T>): Promise<T | null> {
    const component = runtime();
    signal.throwIfAborted();
    if (!component || pending || stop.signal.aborted) return null;
    const cancellation = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(75_000)]);
    pending = withLab(component, join(home, 'state', 'n8n'), cancellation, execute);
    try { return await pending as T; }
    catch { signal.throwIfAborted(); return null; }
    finally { pending = undefined; }
  }
  return {
    async search(input: string, signal: AbortSignal) {
      const key = input.toLocaleLowerCase('ru');
      const candidates = entries.filter(node => Object.values(node).join(' ').toLocaleLowerCase('ru').includes(key));
      const types = [...new Set(candidates.map(item => item.type))];
      if (!types.length) return { items: [], limited: false };
      const catalog = await query(signal, async api => z.object({ results: z.string() }).parse(
        await api.testTool('search_nodes', { queries: types.map(type => type.split('.').at(-1)) })).results);
      return { items: candidates.filter(row => !catalog || catalog.includes(row.type)), limited: !catalog };
    },
    async describe(id: string, signal: AbortSignal) {
      const item = entries.find(entry => entry.id === id);
      if (!item) throw new Error('Unknown node');
      const verified = await query(signal, async api => z.object({ definitions: z.string() }).parse(
        await api.testTool('get_node_types', { nodeIds: [{ nodeId: item.type }] })).definitions.includes(item.type));
      if (item.id==='communicate') return {item,limited:!verified,example:{operation:item.operation,parameters:{target:'origin'}},
        access:['origin · фрагмент вопроса и ответ в исходную беседу','notice · уведомление через отдельного бота Mattermost в согласованный канал'],
        approval:'Каждая отправка требует отдельного решения человека. Проверка графа не отправляет сообщения.'};
      const about = Object.entries(stepCatalog).find(([type]) => type === item.id)?.[1];
      return { item, example: { operation: item.operation }, limited: !verified, ...(about && { about }) };
    },
    validate(graph: WorkflowDocument, signal: AbortSignal) {
      return query(signal, async api => {
        const nodes = draftGraph(graph).nodes.map(({ type, typeVersion, parameters }) => ({ type, typeVersion, parameters }));
        return z.object({ valid: z.boolean() }).parse(await api.testTool('validate_node_config', { nodes })).valid;
      });
    },
    compare(from: WorkflowDocument, to: WorkflowDocument, signal: AbortSignal) {
      return query(signal, async api => {
        const first = draftGraph(from);
        const second = draftGraph(to);
        second.nodes[0] = first.nodes[0]!;
        const initial = copy.parse(await api.request('POST', 'workflows', first));
        await api.allowTestWorkflow(initial.id);
        const updated = copy.parse(await api.request('PUT', 'workflows/' + initial.id, second));
        if (initial.id !== updated.id) throw new Error('Wrong copy');
        const result = delta.parse(await api.testTool('get_workflow_versions_diff', {
          workflowId: initial.id, fromVersionId: initial.versionId, toVersionId: updated.versionId,
        }));
        // Instructions and placement are intentionally compared in the core.
        return { added: result.nodesAdded.length, removed: result.nodesRemoved.length, modified: result.nodesModified.length,
          connections: result.connectionsAdded.length + result.connectionsRemoved.length };
      });
    },
    async close() { stop.abort(); await pending?.catch(() => {}); },
  };
}
export type GraphInspection = ReturnType<typeof graphInspection>;
