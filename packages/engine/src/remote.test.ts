import { expect, it, vi } from 'vitest';
import type { GraphNode } from '@flow/shared';
import { EngineResponseError } from './api.js';
import { n8nEngine } from './deploy.js';
import { remoteN8n } from './remote.js';

const key = 'k'.repeat(40);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

it('calls only the public API on the configured origin with the key', async () => {
  const transport = vi.fn<typeof fetch>(async () => json({ id: 'abc', active: true }));
  const api = remoteN8n({ origin: 'http://n8n-main:5678', apiKey: key, transport });
  expect(await n8nEngine(api).active('abc')).toBe(true);
  const [url, init] = transport.mock.calls[0]!;
  expect(url).toBe('http://n8n-main:5678/api/v1/workflows/abc');
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { 'x-n8n-api-key': key } });
  await expect(api.request('GET', 'credentials')).rejects.toThrow('Invalid n8n operation');
  await expect(api.request('GET', '../rest/login')).rejects.toThrow('Invalid n8n operation');
  expect(transport).toHaveBeenCalledOnce();
});

it('rejects unsafe origins and keys, and surfaces HTTP failures without the body', async () => {
  for (const origin of ['http://n8n-main:5678/api', 'http://user:pw@n8n-main:5678', 'file:///etc', 'n8n-main:5678'])
    expect(() => remoteN8n({ origin, apiKey: key })).toThrow();
  expect(() => remoteN8n({ origin: 'http://n8n-main:5678', apiKey: 'short' })).toThrow('Invalid n8n API key');
  const api = remoteN8n({ origin: 'http://n8n-main:5678', apiKey: key, transport: async () => json({ message: key }, 401) });
  const failure = await api.request('GET', 'workflows').catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(EngineResponseError);
  expect(String(failure)).not.toContain(key);
});

it('compiles a team approval into the inbox wait and the decision step', async () => {
  const { graphNodes, linearConnections } = await import('./lab.js');
  const { connectSteps, workflowDocument } = await import('@flow/shared');
  const nodes: GraphNode[] = [
    { id: 'summary', name: 'Сводка', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй ошибки.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  const graph = { schemaVersion: 1, id: 'team-flow', name: 'Команда', project: 'billing', trigger: { kind: 'manual' }, nodes,
    connections: connectSteps(nodes) };
  expect(workflowDocument.safeParse(graph).success).toBe(false);
  expect(workflowDocument.safeParse({ ...graph, deployment: 'team', nodes: [nodes[1], nodes[0]], connections: connectSteps([nodes[1]!, nodes[0]!]) }).success).toBe(false);
  const compiled = graphNodes(workflowDocument.parse({ ...graph, deployment: 'team' }));
  expect(compiled.map(node => [node.id, node.name, node.type, node.parameters.operation])).toEqual([
    ['summary', 'Step 1', 'CUSTOM.flowStep', 'agent'],
    ['approval-1', 'Step 2', 'CUSTOM.flowApproval', 'approval'],
    ['approval-1-decision', 'Step 3', 'CUSTOM.flowStep', 'decision'],
  ]);
  expect(Object.keys(linearConnections(compiled))).toEqual(['Step 1', 'Step 2']);
});
