import { expect, it } from 'vitest';
import { connectSteps, summaryGraph, workflowDocument, type GraphNode } from '@flow/shared';
import { createRedactor } from '@flow/logging';
import { editorGraph, openEditorCopy, importEditorCopy } from './editor.js';
import { N8nApi } from './api.js';

const graph = summaryGraph('sample', 'billing-api', 'billing');
const id = 'isolated';

it('projects only the editor surface, restores hidden parameters and derives order from the path', () => {
  const copy = editorGraph(graph);
  expect(JSON.stringify(copy)).not.toMatch(/Сгруппируй|billing|analyst":|model|prompt|connection":/);
  copy.nodes[1]!.name = 'Сводка за ночь';
  copy.nodes[1]!.position = [360, 90];
  const nodes = structuredClone(graph.nodes);
  nodes[1]!.name = 'Сводка за ночь';
  nodes[1]!.position = [360, 90];
  copy.nodes.reverse();
  const connections = connectSteps(nodes);
  expect(importEditorCopy(graph, id, { ...copy, id, connections })).toEqual({ ...graph, nodes, connections });
});

it('rejects injected steps, credentials, expressions, side exits and activation', () => {
  const draft = editorGraph(graph);
  const node = draft.nodes[1]!;
  const unsafe = [
    { id: 'other' }, { active: true }, { activeVersionId: '1' }, { pinData: { injected: true } },
    { name: '=run()' }, { connections: {} },
    ...[{ credentials: {} }, { type: 'n8n-nodes-base.code' }, { disabled: true }, { id: 'other' },
      { notes: 'hidden' }, { typeVersion: 2 }, { parameters: { operation: 'agent', url: 'https://example.invalid' } },
      { parameters: { operation: 'compose' } }, { name: '{{ $env }}' }, { position: [-400000, 1] }]
      .map(update => ({ nodes: [draft.nodes[0], { ...node, ...update }, draft.nodes[2]] })),
  ];
  for (const value of unsafe) expect(() => importEditorCopy(graph, id, { ...draft, ...value })).toThrow();
});

it('never opens editor resources on the working engine', async () => {
  const api = new N8nApi(4300, 'gate', 'proof', new AbortController().signal, async () => {
    throw new Error('Unexpected engine request');
  });
  await expect(api.editorInfo('/rest/login')).rejects.toThrow('Forbidden');
  await expect(api.editorAsset('/assets/app.js')).rejects.toThrow('Forbidden');
});


it('keeps local URLs and nested configuration private and discards default grid movement', async () => {
  const internal = 'http://127.0.0.1:61000';
  const data = { ...editorGraph(graph), id, active: false, isArchived: false, activeVersionId: null,
    versionId: 'version', versionCounter: 1, updatedAt: 'now', createdAt: 'now', checksum: 'one',
    homeProject: { id: 'temporary', type: 'personal', name: internal }, settings: { token: 'hidden' } };
  const copy = await openEditorCopy({
    request: async () => data,
    editorInfo: async path => ({ data: path === '/rest/settings' ?
      { versionCli: '1.0.0', sso: { loginUrl: internal }, license: { consumerId: internal }, userManagement: { token: 'hidden' } } : data }),
  }, graph, createRedactor());
  expect(JSON.stringify([copy.settings, copy.user, copy.read(), copy.personal])).not.toMatch(/127\.0\.0\.1|hidden/);
  const compact = editorGraph(graph);
  compact.nodes[1]!.parameters = {} as never;
  compact.nodes[1]!.position = [256, 0];
  expect(importEditorCopy(graph, id, compact)).toEqual(graph);
  await expect(copy.save({ ...compact, versionId: 'old', expectedChecksum: 'one' })).rejects.toThrow('Stale');
  await expect(copy.save({ ...compact, versionId: 'version', expectedChecksum: 'old' })).rejects.toThrow('Stale');
});

it('preserves a wait while hiding its object and duration on the native editor surface', () => {
  const wait: GraphNode = { id: 'response', name: 'Ожидание ответа', type: 'wait', position: [500, 0],
    parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes: 777 } };
  const nodes = [...graph.nodes.slice(0, 2), wait, graph.nodes[2]!];
  const source = workflowDocument.parse({ ...graph, nodes, connections: connectSteps(nodes) });
  const copy = editorGraph(source);
  expect(copy.nodes.map(node => node.type)).toEqual(['CUSTOM.flowStep', 'CUSTOM.flowStep', 'CUSTOM.flowWait', 'CUSTOM.flowStep']);
  expect(JSON.stringify(copy)).not.toMatch(/mr-17|777|gitlab/);
  expect(importEditorCopy(source, id, copy)).toEqual(source);
  copy.nodes[2]!.type = 'CUSTOM.flowStep';
  expect(() => importEditorCopy(source, id, copy)).toThrow();
});
