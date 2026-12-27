import { extname } from 'node:path';
import { graphStepLabels, type WorkflowDocument } from '@flow/shared';
import type { EditorCopy, N8nApi } from '@flow/engine';

// HTTPS is intercepted only in an in-memory partition. No upstream fetch,
// redirect, browser cookie, browser-supplied header or URL reaches n8n.
export const editorOrigin = 'https://editor.flow.invalid';
export function isEditorUrl(value: string) {
  try {
    const url = new URL(value);
    return value.length < 4096 && url.origin === editorOrigin && url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}
const mime: Record<string, string> = {
  '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
};
const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'", "object-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "worker-src 'none'",
].join('; ');
function response(body: ConstructorParameters<typeof Response>[0], type = 'application/json', status = 200) {
  return new Response(body, { status, headers: {
    'Content-Type': type, 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-DNS-Prefetch-Control': 'off',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=()',
  } });
}
const json = (data: unknown) => response(JSON.stringify({ data }));
const deny = () => response(null, 'text/plain', 403);
const stepType = {
  name: 'CUSTOM.flowStep', displayName: 'Шаг процесса', icon: 'fa:tasks', version: 1, group: ['transform'],
  defaults: { name: 'Шаг процесса' }, description: 'Операция «Потока» на изолированной копии',
  inputs: ['main'], outputs: ['main'], properties: [{
    name: 'operation', displayName: 'Действие', type: 'options', default: 'agent',
    options: Object.entries(graphStepLabels).flatMap(([value, name]) => value === 'communicate' ? [] : [{ name, value }]),
  }],
};
async function input(request: Request, signal: AbortSignal) {
  const limit = 96 * 1024;
  if (!request.body || Number(request.headers.get('content-length')) > limit ||
      !request.headers.get('content-type')?.startsWith('application/json')) throw new Error('Invalid body');
  const reader = request.body.getReader();
  let size = 0;
  const parts: Uint8Array[] = [];
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { abort(); throw new Error('Large edit'); }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } finally { signal.removeEventListener('abort', abort); }
}

export function editorProtocol(api: Pick<N8nApi, 'editorAsset'>, copy: EditorCopy) {
  const document = '/workflow/' + copy.id;
  const resource = '/rest/workflows/' + copy.id;
  const lifetime = new AbortController();
  let updating: Promise<unknown> | undefined;
  let rejected = false;
  let attempts = 0;
  let disconnect: (() => void) | undefined;
  function heartbeat() {
    disconnect?.();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = () => controller.enqueue(new TextEncoder().encode(':local\n\n'));
        const timer = setInterval(send, 12_000);
        disconnect = () => { clearInterval(timer); disconnect = undefined; if (controller.desiredSize !== null) controller.close(); };
        send();
      },
      cancel() { disconnect?.(); },
    });
    return response(stream, 'text/event-stream');
  }
  async function serve(request: Request): Promise<Response> {
    if (lifetime.signal.aborted || !isEditorUrl(request.url)) return deny();
    const path = new URL(request.url).pathname;
    if (request.method === 'PATCH' && path === resource) {
      const attempt = ++attempts;
      if (updating) { rejected = true; return response(null, 'text/plain', 409); }
      try {
        updating = input(request, AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(4000)])).then(value => {
          if (lifetime.signal.aborted) throw new Error('Closed');
          return copy.save(value);
        });
        const saved = await updating;
        rejected = attempt !== attempts;
        return json(saved);
      } catch {
        rejected = true;
        return response(JSON.stringify({ message: 'Правка недоступна для этой схемы.' }), 'application/json', 400);
      } finally { updating = undefined; }
    }
    if (request.method === 'POST' && path === '/rest/workflow-dependencies/counts') return json({});
    if (request.method !== 'GET') return deny();
    try {
      if (path === document) return response(await api.editorAsset('/'), 'text/html; charset=utf-8');
      if (path === '/rest/login') return json(copy.user);
      if (path === '/rest/module-settings') return json({});
      if (path === '/rest/settings') return json(copy.settings);
      if (path === '/rest/projects/personal' || path === '/rest/projects/' + copy.personal.id) return json(copy.personal);
      if (path === '/rest/projects/my-projects') return json([copy.personal]);
      if (path === resource) return json(copy.read());
      if (path === '/types/nodes.json') return response(JSON.stringify([stepType]));
      if (path === '/types/credentials.json') return response('[]');
      if (path === '/rest/push') return heartbeat();
      if (path === '/rest/projects/count') return json({ personal: 1, team: 0 });
      if (path === '/rest/license') return json({ plan: { id: 'local', name: 'Community' }, usage: { activeWorkflowTriggers: { limit: 0, value: 0 } } });
      if (path === '/rest/roles') return json({ global: [], project: [], credential: [], workflow: [] });
      if (path === resource + '/collaboration/write-lock') return json(null);
      if (path === resource + '/executions/last-successful') return json(null);
      if (path === '/rest/workflow-history/workflow/' + copy.id + '/version/' + copy.read().versionId) return json(copy.read());
      if (['/rest/favorites', '/rest/credentials', '/rest/active-workflows', '/rest/tags', '/rest/variables',
        '/rest/folders', '/rest/credentials/for-workflow', '/rest/credentials/for-project'].includes(path)) return json([]);
      const type = mime[extname(path)];
      if (type && /^\/(?:assets|static)\/[\w.-]+$|^\/favicon\.ico$/.test(path)) return response(await api.editorAsset(path), type);
    } catch { return deny(); }
    return deny();
  }
  return {
    url: editorOrigin + document, serve,
    close() { lifetime.abort(); disconnect?.(); },
    async finish(): Promise<WorkflowDocument | null> {
      lifetime.abort();
      disconnect?.();
      await updating?.catch(() => {});
      return rejected ? null : copy.graph();
    },
  };
}
