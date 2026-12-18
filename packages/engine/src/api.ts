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

async function decode(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new EngineResponseError(response.status);
  }
  if (!response.body || response.status === 204) return null;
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
  if (!length) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new Error('Invalid n8n response'); }
}

export class N8nApi {
  readonly #origin: string;
  readonly #gate: string;
  readonly #proof: string;
  readonly #signal: AbortSignal;
  #apiKey?: string;
  #browserId = secret();

  constructor(readonly port: number, gate: string, proof: string, signal: AbortSignal) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid n8n endpoint');
    this.#origin = 'http://127.0.0.1:' + port;
    this.#gate = gate;
    this.#proof = proof;
    this.#signal = signal;
  }

  async #send(method: Method, path: string, headers: HeaderMap, data?: unknown, timeout = 10_000) {
    const response = await fetch(this.#origin + path, {
      method, redirect: 'error',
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

  async connect(vault: EngineVault, owner: Awaited<ReturnType<typeof identity>>) {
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
    const response = await this.#send('POST', '/rest/api-keys', session,
      { label: 'flow-' + secret().slice(0, 10), scopes, expiresAt: null });
    const parsed = apiKeyResponse.safeParse(await decode(response));
    if (!parsed.success) throw new Error('Invalid n8n key response');
    this.#apiKey = parsed.data.data.rawApiKey;
    await vault.put('n8n.api', this.#apiKey);
    workflowList.parse(await this.request('GET', 'workflows?limit=1'));
  }

  async request(method: Method, path: string, data?: unknown) {
    if (!this.#apiKey || !/^(workflows|executions)(?:\/[a-zA-Z0-9_-]+)*(?:\?[a-zA-Z0-9%_=&-]+)?$/.test(path)) {
      throw new Error('Invalid n8n operation');
    }
    return decode(await this.#send(method, '/api/v1/' + path, { 'x-n8n-api-key': this.#apiKey }, data));
  }

  async resume(execution: string, location: string, runId: string) {
    const url = new URL(location);
    if (!/^[1-9][0-9]{0,18}$/.test(execution) || url.origin !== this.#origin || url.username || url.password ||
        url.pathname !== '/webhook-waiting/' + execution || url.hash ||
        !/^\?signature=[0-9a-f]{64}$/.test(url.search)) throw new Error('Invalid resume URL');
    const response = await this.#send('POST', url.pathname + url.search, {}, { runId }, 20_000);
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
