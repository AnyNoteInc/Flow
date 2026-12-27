import type { ReplyOutcome } from '@flow/shared';
import { loopback } from './loopback.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export interface EngineVault {
  get(name: string): Promise<string | undefined>;
  put(name: string, value: string): Promise<unknown>;
}

export const ownerEmail = 'owner@flow.invalid';
const scopes = ['workflow:list', 'workflow:read', 'workflow:create', 'workflow:update',
  'workflow:activate', 'workflow:deactivate', 'execution:list', 'execution:read', 'execution:stop'];
const apiKeyResponse = z.object({ data: z.object({ rawApiKey: z.string().min(24).max(4096) }) });
const workflowList = z.object({ data: z.array(z.object({ id: z.string() })) });

export const secret = () => randomBytes(32).toString('hex');

export async function identity(vault: EngineVault, initialized = false) {
  const getOrCreate = async (name: string, suffix = '') => {
    const existing = await vault.get(name);
    if (existing) return existing;
    if (initialized) throw new Error('Missing n8n credential');
    const value = secret() + suffix;
    await vault.put(name, value);
    return value;
  };
  return {
    encryptionKey: await getOrCreate('n8n.encryption'),
    password: await getOrCreate('n8n.owner', 'aZ6'),
    apiKey: await vault.get('n8n.api'),
  };
}

export class EngineResponseError extends Error {
  constructor(readonly status: number) { super('n8n HTTP ' + status); }
}

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
type HeaderMap = Record<string, string>;

async function readBody(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new EngineResponseError(response.status);
  }
  if (!response.body || response.status === 204) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 4_194_304) {
      await reader.cancel();
      throw new Error('Oversized n8n response');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function decode(response: Response): Promise<unknown> {
  const body = await readBody(response);
  if (!body) return null;
  try { return JSON.parse(body) as unknown; }
  catch { throw new Error('Invalid n8n response'); }
}

/** The only public API resources Flow uses, locally and on the team server. */
export const publicApiPath = /^(workflows|executions)(?:\/[a-zA-Z0-9_-]+)*(?:\?[a-zA-Z0-9%_=&-]+)?$/;

export class N8nApi {
  readonly #origin: string;
  readonly #gate: string;
  readonly #proof: string;
  readonly #signal: AbortSignal;
  readonly #sendLocal: typeof loopback;
  #apiKey?: string;
  #testSession?: HeaderMap;
  #editorSession?: HeaderMap;
  #testKey?: string;
  #next = 0;
  #browserId = secret();

  constructor(readonly port: number, gate: string, proof: string, signal: AbortSignal, sendLocal = loopback) {
    this.#sendLocal = sendLocal;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid n8n endpoint');
    this.#origin = 'http://127.0.0.1:' + port;
    this.#gate = gate;
    this.#proof = proof;
    this.#signal = signal;
  }

  async #send(method: Method, path: string, headers: HeaderMap, data?: unknown, timeout = 10_000, maxBytes?: number) {
    const response = await this.#sendLocal(this.#origin + path, {
      method, redirect: 'error', maxBytes,
      headers: { 'content-type': 'application/json', ...headers, 'x-flow-engine': this.#gate },
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(timeout)]),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return response;
  }

  async healthy() {
    try {
      const response = await this.#send('GET', '/healthz/readiness', {}, undefined, 2000);
      await response.body?.cancel();
      return response.ok && response.headers.get('x-flow-proof') === this.#proof;
    } catch { return false; }
  }

  async connect(vault: EngineVault, owner: Awaited<ReturnType<typeof identity>>, purpose?: 'test' | 'editor') {
    if (!await this.healthy()) throw new Error('Unexpected n8n listener');
    if (owner.apiKey) {
      this.#apiKey = owner.apiKey;
      try {
        workflowList.parse(await this.request('GET', 'workflows?limit=1'));
        return;
      } catch (error) {
        if (!(error instanceof EngineResponseError && error.status === 401)) throw error;
      }
    }
    const headers = { origin: this.#origin, 'browser-id': this.#browserId };
    const login = await this.#send('POST', '/rest/login', headers,
      { emailOrLdapLoginId: ownerEmail, password: owner.password });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    await login.body?.cancel();
    if (!login.ok || !cookie) throw new EngineResponseError(login.status);
    const session = { ...headers, cookie };
    if (purpose === 'test') this.#testSession = session;
    if (purpose === 'editor') this.#editorSession = session;
    const response = await this.#send('POST', '/rest/api-keys', session,
      { label: 'flow-' + secret().slice(0, 10), scopes, expiresAt: null });
    const parsed = apiKeyResponse.safeParse(await decode(response));
    if (!parsed.success) throw new Error('Invalid n8n key response');
    this.#apiKey = parsed.data.data.rawApiKey;
    await vault.put('n8n.api', this.#apiKey);
    workflowList.parse(await this.request('GET', 'workflows?limit=1'));
  }

  async editorAsset(path: string) {
    if (!this.#editorSession || !(path === '/' || path === '/favicon.ico' ||
        /^\/(?:assets|static)\/[\w-][\w.-]{0,160}\.(?:js|css|svg|png|woff2?|ttf)$/.test(path))) throw new Error('Forbidden asset');
    const response = await this.#send('GET', path, {}, undefined, 10_000, 8_388_608);
    if (!response.ok) throw new Error('Unavailable asset');
    return new Uint8Array(await response.arrayBuffer());
  }

  async editorInfo(path: string) {
    if (!this.#editorSession || !/^\/rest\/(?:settings|workflows\/[\w-]{1,128})$/.test(path))
      throw new Error('Forbidden resource');
    return (await decode(await this.#send('GET', path, this.#editorSession)));
  }

  async allowTestWorkflow(workflowId: string) {
    if (!this.#testSession || !/^[\w-]{1,128}$/.test(workflowId)) throw new Error('Not a test workflow');
    await decode(await this.#send('PATCH', '/rest/mcp/workflows/toggle-access', this.#testSession,
      { workflowIds: [workflowId], availableInMCP: true }));
  }

  async #rpc(method: string, params: unknown, wait = 35_000) {
    const id = ++this.#next;
    if (!this.#testKey) throw new Error('Missing local MCP connection');
    const response = await this.#send('POST', '/mcp-server/http', {
      accept: 'application/json, text/event-stream', authorization: 'Bearer ' + this.#testKey,
      'mcp-protocol-version': '2025-06-18',
    }, { jsonrpc: '2.0', id, method, params }, wait);
    const body = await readBody(response);
    const message = body.startsWith('{') ? JSON.parse(body) :
      body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(item => item.id === id);
    if (message?.id !== id || message.error || !message.result) throw new Error('Invalid local MCP reply');
    return message.result;
  }

  async testTool(name: 'test_workflow' | 'search_nodes' | 'get_node_types' | 'validate_node_config' | 'get_workflow_versions_diff',
    args: Record<string, unknown>, wait?: number): Promise<unknown> {
    if (!this.#testSession) throw new Error('Test tools disabled');
    if (!this.#testKey) {
      const response = await this.#send('GET', '/rest/mcp/api-key', this.#testSession);
      this.#testKey = z.object({ data: z.object({ apiKey: z.string().min(24).max(4096) }) }).parse(await decode(response)).data.apiKey;
      const setup = await this.#rpc('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flow-test', version: '1' },
      });
      if (!setup.capabilities?.tools) throw new Error('Unsupported MCP');
    }
    const result = await this.#rpc('tools/call', { name, arguments: args }, wait);
    if (result.isError || !result.structuredContent) throw new Error('Local tool failed');
    return result.structuredContent;
  }

  async request(method: Method, path: string, data?: unknown) {
    if (!this.#apiKey || !publicApiPath.test(path)) {
      throw new Error('Invalid n8n operation');
    }
    return decode(await this.#send(method, '/api/v1/' + path, { 'x-n8n-api-key': this.#apiKey }, data));
  }

  async resume(execution: string, location: string, runId: string, outcome?: ReplyOutcome) {
    const url = new URL(location);
    if (!/^[1-9][0-9]{0,18}$/.test(execution) || url.origin !== this.#origin || url.username || url.password ||
        url.pathname !== '/webhook-waiting/' + execution || url.hash ||
        !/^\?signature=[0-9a-f]{64}$/.test(url.search)) throw new Error('Invalid resume URL');
    const response = await this.#send('POST', url.pathname + url.search, {}, { runId, response: outcome }, 20_000);
    // The built-in waiting endpoint may acknowledge with plain text. Reconcile its
    // outcome from execution history instead of treating an empty reply as a failure.
    await response.body?.cancel();
    if (!response.ok) throw new EngineResponseError(response.status);
  }

  async webhook(path: string, data: unknown) {
    if (!/^webhook(?:-waiting)?\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?$/.test(path)) {
      throw new Error('Invalid n8n webhook');
    }
    // A newly activated webhook is registered asynchronously. Retry only a missing
    // route, never a lost response, an execution error, or a resume request.
    for (let attempt = 0; ; attempt++) {
      const response = await this.#send('POST', '/' + path, {}, data, 20_000);
      if (response.status !== 404 || attempt >= 8 || !path.startsWith('webhook/')) return decode(response);
      await response.body?.cancel();
      await delay(Math.min(100 * 2 ** attempt, 800), undefined, { signal: this.#signal });
    }
  }
}
