import { expect, it, vi } from 'vitest';
import type { Runtime } from '@flow/engine';
import { createRedactor } from '@flow/logging';
import { summaryGraph } from '@flow/shared';
import type { WorkflowCatalog } from './workflow-catalog';
import { workflowEditor } from './editor';

const { fromPartition, open } = vi.hoisted(() => ({ fromPartition: vi.fn(), open: vi.fn() }));
vi.mock('electron', () => ({ session: { fromPartition }, BrowserWindow: open }));
vi.mock('@flow/engine', () => ({
  openEditorCopy: async () => ({ id: 'copy' }),
  withLab: async (_runtime: Runtime, _root: string, signal: AbortSignal, task: (api: object) => Promise<void>) =>
    Promise.race([task({}), new Promise((_resolve, reject) => signal.addEventListener('abort', reject, { once: true }))]),
}));

function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), finish: () => resolve() };
}

it('cancels pending setup, detaches the session handler and waits for storage cleanup before closing', async () => {
  const setup = deferred();
  const cleanup = deferred();
  const partition = {
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(), on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
    setProxy: vi.fn(() => setup.promise), clearStorageData: vi.fn(() => cleanup.promise),
  };
  fromPartition.mockReturnValue(partition);
  const graph = summaryGraph('summary', 'billing-api', 'sample');
  const version = { revision: 1, digest: '1'.repeat(64) };
  const get = () => ({ draft: { graph, ...version } });
  const editor = workflowEditor('/sample', () => ({} as Runtime), { get } as unknown as WorkflowCatalog, createRedactor());
  const result = editor.open({ id: graph.id, version });
  await vi.waitFor(() => expect(partition.setProxy).toHaveBeenCalledOnce());
  const closed = vi.fn();
  const stop = editor.close().then(closed);
  setup.finish();
  await vi.waitFor(() => expect(partition.clearStorageData).toHaveBeenCalledOnce());
  expect(partition.webRequest.onBeforeRequest).toHaveBeenLastCalledWith(null);
  expect(open).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  expect(await editor.open({ id: graph.id, version })).toEqual({ status: 'busy' });
  cleanup.finish();
  await stop;
  expect(await result).toEqual({ status: 'unavailable' });
});
