import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BrowserWindow, session } from 'electron';
import { openEditorCopy, withLab, type N8nApi, type Runtime } from '@flow/engine';
import { describeGraphChanges, sameRevision, type EditorResult, type WorkflowDocument, type WorkflowTestTarget } from '@flow/shared';
import type { Redactor } from '@flow/logging';
import { editorProtocol, isEditorUrl } from './editor-protocol';
import { isolateWindow } from './renderer-security';
import type { WorkflowCatalog } from './workflow-catalog';

async function editCopy(api: N8nApi, graph: WorkflowDocument, redactor: Redactor, signal: AbortSignal) {
  const copy = await openEditorCopy(api, graph, redactor);
  signal.throwIfAborted();
  const route = editorProtocol(api, copy);
  const partition = session.fromPartition('editor-' + randomUUID(), { cache: false });
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_request, reply) => reply(null));
  partition.on('will-download', event => event.preventDefault());
  let editor: BrowserWindow | undefined;
  let handled = false;
  const destroy = () => { if (editor && !editor.isDestroyed()) editor.destroy(); };
  try {
    partition.webRequest.onBeforeRequest(({ url, resourceType }, reply) => {
      reply({ cancel: !isEditorUrl(url) || (resourceType === 'mainFrame' && url !== route.url) || resourceType === 'subFrame' });
    });
    await partition.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' });
    signal.throwIfAborted();
    partition.protocol.handle('https', route.serve);
    handled = true;

    editor = new BrowserWindow({
      title: 'Поток · Изолированная копия n8n', width: 1280, height: 820, minWidth: 840, minHeight: 560, show: false,
      webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
        devTools: false, webSecurity: true, spellcheck: false, disableDialogs: true, navigateOnDragDrop: false,
      },
    });
    isolateWindow(editor.webContents);
    editor.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    editor.on('page-title-updated', event => event.preventDefault());
    signal.addEventListener('abort', destroy, { once: true });
    let crashed = false;
    const closed = new Promise<void>(resolve => editor!.once('closed', resolve));
    editor.webContents.once('render-process-gone', () => { crashed = true; destroy(); });
    await editor.loadURL(route.url);
    if (!editor.isDestroyed()) editor.show();
    await closed;
    if (crashed || signal.aborted) throw new Error('Editor terminated');
    return await route.finish();
  } finally {
    signal.removeEventListener('abort', destroy);
    destroy();
    route.close();
    partition.webRequest.onBeforeRequest(null);
    if (handled) partition.protocol.unhandle('https');
    await partition.clearStorageData();
  }
}

export function workflowEditor(home: string, runtime: () => Runtime | undefined, catalog: WorkflowCatalog, redactor: Redactor) {
  let pending: Promise<EditorResult> | undefined;
  let controller: AbortController | undefined;
  function current({ id, version }: WorkflowTestTarget) {
    const { draft, conflict, damagedDraft, applied } = catalog.get(id);
    return !conflict && !damagedDraft && applied?.status !== 'archived' && draft && sameRevision(version, draft) ? draft.graph : null;
  }
  async function edit(target: WorkflowTestTarget, signal: AbortSignal): Promise<EditorResult> {
    try {
      const graph = current(target);
      if (!graph) return { status: 'stale' };
      const active = runtime();
      if (!active) return { status: 'unavailable' };
      const life = new AbortController();
      let windowTask: ReturnType<typeof editCopy> | undefined;
      const result = await withLab(active, join(home, 'state', 'n8n'), signal, api => {
        windowTask = editCopy(api, graph, redactor, AbortSignal.any([signal, life.signal]));
        return windowTask;
      }, undefined, 'editor').finally(async () => {
        life.abort();
        await windowTask?.catch(() => {});
      });
      if (!result) return { status: 'invalid' };
      if (!current(target)) return { status: 'stale' };
      const changes = describeGraphChanges(graph, result);
      return changes.length ? { status: 'changed', graph: result, changes, version: target.version } : { status: 'cancelled' };
    } catch { return { status: 'unavailable' }; }
  }
  return {
    open(target: WorkflowTestTarget): Promise<EditorResult> {
      if (pending) return Promise.resolve({ status: 'busy' });
      controller = new AbortController();
      pending = edit(target, controller.signal).finally(() => {
        controller?.abort();
        controller = pending = undefined;
      });
      return pending;
    },
    async close() {
      controller?.abort();
      await pending;
    },
  };
}
