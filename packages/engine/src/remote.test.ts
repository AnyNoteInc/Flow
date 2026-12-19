import { expect, it, vi } from 'vitest';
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
