import { expect, it, vi } from 'vitest';
import type { EditorCopy } from '@flow/engine';
import { summaryGraph } from '@flow/shared';
import { editorOrigin, editorProtocol, isEditorUrl } from './editor-protocol';

function fixture() {
  const graph = summaryGraph('summary', 'sample', 'main');
  const save = vi.fn<EditorCopy['save']>();
  const copy = { id: 'copy', graph: () => graph, read: () => ({ versionId: 'one' }), personal: { id: 'test' }, save };
  const editorAsset = vi.fn();
  const route = editorProtocol({ editorAsset }, copy as unknown as EditorCopy);
  const path = editorOrigin + '/rest/workflows/copy';
  const patch = (body: string | ReadableStream<Uint8Array>) =>
    route.serve(new Request(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit));
  return { route, save, editorAsset, patch, graph };
}

it('denies other origins, copies, non-editor resources, execution and activation', async () => {
  const { route, save, editorAsset } = fixture();
  for (const url of ['http://127.0.0.1:5678/', 'https://editor.flow.invalid.bad/', 'file:///etc/', 'flow://ui/',
    'https://me@editor.flow.invalid/', 'blob:' + editorOrigin]) expect(isEditorUrl(url)).toBe(false);
  for (const path of ['/rest/workflows/missing', '/rest/workflows/copy/activate', '/rest/workflows/run',
    '/rest/api-keys', '/rest/credentials/secret', '/rest/executions', '/rest/push/something', '/api/v1/workflows',
    '/webhook/ignored', '/mcp-server/http', '/assets/%2e%2e/rest/owner', '/static/%2fetc.js']) {
    for (const method of ['GET', 'PATCH', 'POST', 'DELETE']) {
      const response = await route.serve(new Request(editorOrigin + path, { method }));
      expect(response.status, path).toBe(403);
    }
  }
  expect(save).not.toHaveBeenCalled();
  expect(editorAsset).not.toHaveBeenCalled();
});

it('rejects oversized or unfinished edits and cancels the reader when closing', async () => {
  const { route, patch, save } = fixture();
  expect((await patch(' '.repeat(97 * 1024) + '{}')).status).toBe(400);
  const cancel = vi.fn();
  const result = patch(new ReadableStream({ cancel }));
  expect(await route.finish()).toBeNull();
  expect((await result).status).toBe(400);
  expect(cancel).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

it('never offers an older save when a second edit was refused before it completed', async () => {
  const { route, patch, save } = fixture();
  let resolve!: (result: ReturnType<EditorCopy['read']>) => void;
  save.mockReturnValue(new Promise(done => { resolve = done; }));
  const first = patch('{}');
  expect((await patch('{}')).status).toBe(409);
  resolve({} as ReturnType<EditorCopy['read']>);
  expect((await first).status).toBe(200);
  expect(await route.finish()).toBeNull();
});
