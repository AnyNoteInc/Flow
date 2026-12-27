import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectSteps, summaryGraph } from '@flow/shared';
import { draftGraph, draftSeconds, executeDraft, graphNodes, withLab } from './lab.js';
import { cleanLabs, ephemeralProfile } from './profile.js';

let home: string;
let root: string;
beforeEach(async () => {
  home = await mkdtemp(join(await realpath(tmpdir()), 'flow-tests-'));
  root = join(home, 'state', 'n8n');
  await mkdir(root, { recursive: true });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('removes abandoned lab profiles but never uses a name alone as proof of ownership', async () => {
  await ephemeralProfile(root, 'lab-test');
  await ephemeralProfile(root, 'lab-editor');
  const foreign = join(root, 'lab-test-ABC123');
  await mkdir(foreign);
  await writeFile(join(foreign, '.flow-ephemeral'), '1'.repeat(64));
  await cleanLabs(root);
  expect(await readdir(root)).toEqual(['lab-test-ABC123']);
});

it('checks directory identities when the profile or state ancestor is replaced', async () => {
  const tmp = await ephemeralProfile(root, 'lab-test');
  const marker = await readFile(join(tmp.path, '.flow-ephemeral'));
  await rename(tmp.path, tmp.path + '.old');
  await mkdir(tmp.path);
  await writeFile(join(tmp.path, '.flow-ephemeral'), marker);
  await expect(tmp.close()).rejects.toThrow();
  await cleanLabs(root);
  expect(await readFile(join(tmp.path, '.flow-ephemeral'))).toEqual(marker);
  await rename(join(home, 'state'), join(home, 'other'));
  await symlink(join(home, 'other'), join(home, 'state'), 'junction');
  await expect(cleanLabs(root)).rejects.toThrow();
  await expect(ephemeralProfile(root, 'lab-editor')).rejects.toThrow();
});

it('clears the profile on component and startup failures', async () => {
  const runtime = { node: 'absent', cli: 'absent', launcher: '', version: '0', nodeMajor: '0', extensions: root };
  await expect(withLab(runtime, root, new AbortController().signal, async () => {})).rejects.toThrow('startup');
  expect(await readdir(root)).toEqual([]);
});

it('allows only generated trigger parameters and projected node IDs to cross into n8n', () => {
  const graph = summaryGraph('sample', 'example', 'channel');
  const draft = draftGraph(graph);
  expect(draft.nodes.map(n => n.type)).toEqual(['n8n-nodes-base.webhook', ...Array(3).fill('CUSTOM.flowStep')]);
  expect(draft.nodes.slice(1).map(n => n.id)).toEqual(graph.nodes.map(n => n.id));
  expect(JSON.stringify(draft)).not.toMatch(/example|сводк|Сгруппируй|channel|prompt|connection":/);
  expect(() => draftGraph({ ...graph, nodes: [{ ...graph.nodes[0], type: 'code' } as never] })).toThrow();
});

it('gives every agent of a checked process its time, within the hour n8n allows', async () => {
  const graph = summaryGraph('sample', 'example', 'channel');
  const agents = (count: number) => {
    const [source, agent, message] = graph.nodes;
    const nodes = [source!, ...Array.from({ length: count }, (_, i) => ({ ...agent!, id: 'agent-' + i, name: 'Агент ' + i })), message!];
    return { ...graph, nodes, connections: connectSteps(nodes) };
  };
  expect([0, 1, 3, 20].map(count => draftSeconds(agents(count)))).toEqual([60, 360, 960, 3600]);
  const testTool = vi.fn(async () => ({ status: 'success', executionId: '7' }));
  const api = { request: async () => ({ id: 'copy', active: false }), allowTestWorkflow: async () => {}, testTool };
  await executeDraft(api, graph, 'run', vi.fn());
  // The answer is awaited a little longer than the check may take, so that n8n itself reports the timeout.
  expect(testTool).toHaveBeenCalledExactlyOnceWith('test_workflow', expect.objectContaining({ workflowId: 'copy', timeout: 360 }), 370_000);
});

it('projects a browser step without its site, task or sign-in', () => {
  const graph = summaryGraph('sample', 'example', 'channel');
  const browser = { id: 'site', name: 'Сайт', type: 'browser' as const, position: [0, 200] as [number, number],
    parameters: { url: 'https://portal.example.test/report', task: 'Скачай отчёт за неделю', signin: 'person' as const } };
  const nodes = [graph.nodes[0]!, browser, ...graph.nodes.slice(1)];
  const document = { ...graph, nodes, connections: connectSteps(nodes) };
  const live = graphNodes(document).find(n => n.id === 'site');
  expect(live).toMatchObject({ type: 'CUSTOM.flowBrowser', parameters: { operation: 'browser' } });
  expect(graphNodes(document, true).find(n => n.id === 'site')?.parameters).toEqual({ operation: 'preview' });
  expect(JSON.stringify(graphNodes(document))).not.toMatch(/portal|отчёт|person/);
});
