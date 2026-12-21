import type * as Child from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadStream, realpathSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { manifests, protocolVersion, serverIntegrity } from '@flow/mcp';
import { serverSnapshot, type UpstreamRequest } from '@flow/shared';
import { upstreamPool } from '../src/adapters.js';

const crash = vi.hoisted(() => ({ enabled: false }));
vi.mock('node:child_process', async importOriginal => {
  const child = await importOriginal<typeof Child>();
  return { ...child, spawn: (...args: Parameters<typeof child.spawn>) => crash.enabled ?
    child.spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: ['pipe', 'pipe', 'ignore'] }) : child.spawn(...args) };
});

const server = serverSnapshot.parse({
  name: 'docs', origin: { kind: 'user' }, transport: 'stdio', target: 'flow-search', environment: [], args: [],
  scripts: [{ path: 'flow-search.cjs', digest: serverIntegrity }],
  requested: ['search'], disabled: [], roles: ['chat'], ask: [], workflows: [], projects: [],
});
const remote = { ...server, name: 'issues', transport: 'https' as const, scripts: [], target: 'https://search.invalid/mcp' };
const action = { name: 'search', arguments: { query: 'PAY-241' } };
const request: UpstreamRequest = { server, allow: ['search'], action };
const signal = new AbortController().signal;
let folder: string;
const binary = { path: '', sha256: '' };
afterAll(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });
beforeAll(async () => {
  folder = await mkdtemp(join(realpathSync(tmpdir()), 'flow-peer-'));
  const path = join(folder, process.platform === 'win32' ? 'node.exe' : 'node');
  await copyFile(process.execPath, path);
  binary.path = path;
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  binary.sha256 = sum.digest('hex');
});

it('initializes and uses the pinned stdio peer and the HTTPS double without returning credentials', async () => {
  const pool = upstreamPool({ binary });
  const credential = randomUUID();
  try {
    const list = await pool.request({ server, allow: [] }, signal, async () => true);
    expect(list).toEqual({ type: 'inventory', names: ['search', 'add_comment'] });
    const [local, mock] = await Promise.all([
      pool.request({ ...request, server: { ...server, environment: [{ name: 'FLOW_DEMO_KEY', ref: '${secret:flow-demo}' }] }, credential }, signal, async () => true),
      pool.request({ ...request, server: { ...remote, credentials: '${secret:flow-demo}' }, credential }, signal, async () => true),
    ]);
    expect(local).toMatchObject({ type: 'result', data: { items: [{ id: 'PAY-241' }] } });
    expect(local).toEqual(mock);
    expect(JSON.stringify([local, mock])).not.toContain(credential);
    const comment = { name: 'add_comment', arguments: { target: 'PAY-241', text: 'Только локальный пример' } };
    expect(await pool.request({ ...request, action: comment }, signal, async () => true)).toMatchObject({ type: 'unavailable' });
    expect(await pool.request({ server: { ...server, requested: ['add_comment'] }, action: comment, allow: ['add_comment'] }, signal, async () => true))
      .toEqual({ type: 'result', data: { simulated: true, target: 'PAY-241' } });
  } finally { await pool.close(); }
}, 10_000);

it('rejects shell argument substitution, alternate names, unsigned binaries, extra query keys and redirects', async () => {
  const post = vi.fn(async () => ({ status: 307, url: 'https://other.invalid/mcp' }));
  const pool = upstreamPool({ binary: { ...binary, sha256: '0'.repeat(64) }, post });
  const rejected = [
    request, { ...request, server: { ...remote, target: 'http://search.invalid/mcp' } },
    { ...request, server: { ...server, args: ['--eval'] } },
    { ...request, server: { ...server, target: 'sh' } },
    { ...request, server: remote, action: { ...action, name: 'workflow_get' } },
    { ...request, server: remote, action: { ...action, arguments: { query: 'PAY', role: 'chat' } } },
    { ...request, server: { ...remote, disabled: ['search'] } },
  ];
  for (const input of rejected) expect(await pool.request(input, signal, async () => true)).toEqual({ type: 'unavailable' });
  expect(post).not.toHaveBeenCalled();
  expect(await pool.request({ ...request, server: remote }, signal, async () => true)).toEqual({ type: 'unavailable' });
  expect(post).toHaveBeenCalledOnce();
  await pool.close();
});

it('fails closed on substituted tool schemas, oversized replies and a stalled peer while another peer completes', async () => {
  // The limit of the app itself: the local peer is a real process, and a busy CI computer starts it slowly.
  const pool = upstreamPool({ binary, timeout: 5000, post: async url => {
    if (url.includes('search')) return new Promise(() => {});
    return { url, status: 200, body: 'x'.repeat(40_000) };
  } });
  const hanging = pool.request({ ...request, server: remote }, signal, async () => true);
  expect(await pool.request({ ...request, server: remote }, signal, async () => true)).toEqual({ type: 'unavailable' });
  expect(await pool.request({ ...request, server: { ...remote, name: 'more', target: 'https://catalog.invalid/mcp' } }, signal, async () => true))
    .toEqual({ type: 'unavailable' });
  expect(await pool.request(request, signal, async () => true)).toMatchObject({ type: 'result' });
  expect(await hanging).toEqual({ type: 'unavailable' });
  await pool.close();
  for (const bad of [{ ...manifests[0], name: 'workflow_get' }, { ...manifests[0], inputSchema: { type: 'string' } }]) {
    const broken = upstreamPool({ post: async (url, message) => {
      const result = message.method === 'initialize' ?
        { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'flow-search', version: '1' } } :
        { tools: [bad, manifests[1]] };
      return { status: message.id ? 200 : 202, url, body: message.id ? JSON.stringify({ id: message.id, jsonrpc: '2.0', result }) : undefined };
    } });
    expect(await broken.request({ server: remote, allow: [] }, signal, async () => true)).toEqual({ type: 'unavailable' });
    await broken.close();
  }
}, 30_000);

it('refuses the wrong comment recipient and rejects outstanding requests on shutdown', async () => {
  const failure = upstreamPool({ binary });
  const crashed = { ...server, requested: ['add_comment'] };
  expect(await failure.request({ server: crashed, allow: ['add_comment'],
    action: { name: 'add_comment', arguments: { target: 'CAT-17', text: 'Другой проект' } } }, signal, async () => true))
    .toEqual({ type: 'unavailable' });
  crash.enabled = true;
  try { expect(await failure.request(request, signal, async () => true)).toEqual({ type: 'unavailable' }); }
  finally { crash.enabled = false; }
  expect(await failure.request(request, signal, async () => true)).toMatchObject({ type: 'result' });
  await failure.close();
  const pool = upstreamPool({ post: () => new Promise(() => {}) });
  const pending = pool.request({ ...request, server: remote }, signal, async () => true);
  await pool.close();
  expect(await pending).toEqual({ type: 'unavailable' });
  expect(await pool.request(request, signal, async () => true)).toEqual({ type: 'unavailable' });
});


it('requires one last authorization after the handshake and never dispatches a denied action', async () => {
  const methods: string[] = [];
  const pool = upstreamPool({ post: async (url, message) => {
    methods.push(message.method);
    if (!message.id) return { status: 202, url };
    const result = message.method === 'initialize' ?
      { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'flow-search', version: '1' } } : { tools: manifests };
    return { status: 200, url, body: JSON.stringify({ id: message.id, jsonrpc: '2.0', result }) };
  } });
  const approval = vi.fn(async () => false);
  await pool.request({ server: { ...remote, requested: ['add_comment'] }, allow: ['add_comment'],
    action: { name: 'add_comment', arguments: { target: 'CAT-17', text: 'Запрещено' } } }, signal, approval);
  expect(methods).toEqual([]);
  await pool.request({ ...request, server: remote }, signal, approval);
  expect(approval).toHaveBeenCalledOnce();
  expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  await pool.close();
});
