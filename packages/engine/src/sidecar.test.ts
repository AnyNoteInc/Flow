import { createHash } from 'node:crypto';
import { create } from 'tar';
import { link, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extensionFiles, validateExtensions } from './extensions.js';
import { identity, N8nApi } from './api.js';
import { bundledComponent, componentLocation, nodeExecutable, obtainComponent, platformId, safeArchiveEntry } from './component.js';
import { n8nEnvironment, startSidecar } from './sidecar.js';

const version = '1.0.0';
const runtime = { version, nodeMajor: '1', launcher: '', cli: '/runtime/n8n', node: '/runtime/node' };

afterEach(() => { vi.unstubAllGlobals(); });

describe('n8n boundaries', () => {
  it('binds both sockets to loopback, matches slots and inherits no host tokens', () => {
    const env = n8nEnvironment('/fixture', runtime, 3, 64000, 64001);
    expect(env).toMatchObject({
      N8N_HOST: '127.0.0.1', N8N_LISTEN_ADDRESS: '127.0.0.1', N8N_PORT: '64000',
      N8N_CONCURRENCY_PRODUCTION_LIMIT: '3', N8N_USER_FOLDER: '/fixture',
      N8N_RUNNERS_BROKER_LISTEN_ADDRESS: '127.0.0.1', N8N_RUNNERS_BROKER_PORT: '64001',
      N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
      N8N_BLOCK_ENV_ACCESS_IN_NODE: 'true', N8N_COMMUNITY_PACKAGES_ENABLED: 'false',
      N8N_TEMPLATES_ENABLED: 'false', N8N_LICENSE_AUTO_RENEW_ENABLED: 'false', N8N_DISABLED_MODULES: 'mcp-registry',
    });
    expect(Object.keys(env).some(name => /^(OPENAI|CODEX|GITHUB|NODE_OPTIONS|FLOW)|PASSWORD|SECRET|TOKEN|ENCRYPTION_KEY/.test(name))).toBe(false);
    expect(env.NODES_INCLUDE).not.toMatch(/executeCommand|httpRequest|code"/);
  });

  it('reuses opaque credentials and does not replace secrets when a vault is locked', async () => {
    const credentials = new Map<string, string>();
    const vault = {
      get: async (key: string) => credentials.get(key),
      put: vi.fn(async (key: string, value: string) => { credentials.set(key, value); }),
    };
    await expect(identity(vault, true)).rejects.toThrow('Missing n8n credential');
    expect(vault.put).not.toHaveBeenCalled();
    const first = await identity(vault);
    const second = await identity(vault);
    expect(first.encryptionKey === second.encryptionKey && first.password === second.password).toBe(true);
    expect(vault.put).toHaveBeenCalledTimes(2);
    await expect(identity({ ...vault, get: async () => { throw new Error('storage'); } })).rejects.toThrow('storage');
    expect(vault.put).toHaveBeenCalledTimes(2);
  });

  it('blocks owner login on a port without the child proof and never follows redirects', async () => {
    const request = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', request);
    const api = new N8nApi(65000, 'gate', 'proof', new AbortController().signal, request);
    const vault = { get: async () => undefined, put: async () => {} };
    await expect(api.connect(vault, await identity(vault))).rejects.toThrow('Unexpected');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:65000/healthz/readiness', expect.objectContaining({ redirect: 'error' }));
    for (const path of ['//host', '../login', 'webhook/../login', 'webhook/test?secret', 'webhook/a%2fb']) {
      await expect(api.webhook(path, {})).rejects.toThrow();
    }
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failed execution or a resume', async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', request);
    const api = new N8nApi(60000, 'gate', 'proof', new AbortController().signal, request);
    await expect(api.webhook('webhook/a', {})).rejects.toThrow('500');
    await expect(api.webhook('webhook-waiting/25', {})).rejects.toThrow('404');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('restricts component URLs and archive entries', () => {
    expect(componentLocation('https://test.invalid/flow', version).pathname).toMatch(/^\/flow\/n8n-1\.0\.0-/);
    for (const base of ['http://test.invalid', 'file:///tmp', 'https://a@b', 'https://example.invalid#id']) {
      expect(() => componentLocation(base, version)).toThrow();
    }
    for (const name of ['../escape', 'node_modules/../../entry', '/node_modules/module', 'extensions/C:/leak',
      'node_modules\\test', 'node_modules//entry', '.env', 'node_modules/item\u0000']) {
      expect(safeArchiveEntry(name, 'File')).toBe(false);
    }
    expect(safeArchiveEntry('node_modules/pkg', 'SymbolicLink')).toBe(false);
    expect(safeArchiveEntry('extensions/Test.node.js', 'File')).toBe(true);
    expect(safeArchiveEntry('extensions/', 'Directory')).toBe(true);
  });

  it('unpacks only an intact pinned archive and cleans partial files on rejection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-archive-'));
    try {
      await writeFile(join(root, 'component.json'), JSON.stringify({ platform: platformId, n8n: version, node: version }));
      const options = { root, directoryUrl: 'https://test.invalid', version, nodeMajor: '1', launcher: '',
        signal: new AbortController().signal };
      const request = vi.fn();
      vi.stubGlobal('fetch', request);
      for (const entry of [nodeExecutable, 'untrusted']) {
        await writeFile(join(root, entry), 'sample');
        const archive = join(root, 'tmp.tar.gz');
        await create({ gzip: true, cwd: root, file: archive }, ['component.json', entry]);
        const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
        await rename(archive, join(root, sha256 + '.tar.gz'));
        const unpacked = obtainComponent({ ...options, sha256 });
        if (entry === nodeExecutable) {
          const installed = await unpacked;
          expect(await readFile(installed.runtime.node, 'utf8')).toBe('sample');
          await installed.dispose();
        } else await expect(unpacked).rejects.toThrow('Invalid component archive');
        expect((await readdir(root)).some(name => name.startsWith('runtime-'))).toBe(false);
      }
      expect(request).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('uses the n8n inside the app only when it is the pinned one for this computer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-bundled-'));
    const expected = { version, nodeMajor: version.split('.')[0]!, launcher: 'launcher' };
    try {
      const folder = join(root, 'n8n');
      expect(await bundledComponent(folder, expected)).toBeUndefined();
      await mkdir(folder);
      await expect(bundledComponent(folder, expected)).rejects.toThrow();
      const info = { platform: platformId, n8n: version, node: version };
      for (const wrong of [{ platform: 'darwin-other' }, { n8n: '0.0.1' }, { node: '0.0.1' }]) {
        await writeFile(join(folder, 'component.json'), JSON.stringify({ ...info, ...wrong }));
        await expect(bundledComponent(folder, expected)).rejects.toThrow('Unexpected n8n component');
      }
      await writeFile(join(folder, 'component.json'), JSON.stringify(info));
      expect(await bundledComponent(folder, expected)).toEqual({
        ...expected, node: join(folder, nodeExecutable), cli: join(folder, 'node_modules/n8n/bin/n8n'), extensions: join(folder, 'extensions'),
      });
      await symlink(folder, join(root, 'link'), 'junction');
      await expect(bundledComponent(join(root, 'link'), expected)).rejects.toThrow('Unexpected n8n component');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('refuses profile links and unmanaged plugin directories before accessing the vault', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-profile-'));
    try {
      const bin = join(root, 'bin');
      await mkdir(bin);
      await writeFile(join(bin, 'n8n'), '');
      await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
      await mkdir(join(root, 'bad/.n8n/custom'), { recursive: true });
      await symlink(join(root, 'bad'), join(root, 'link'), 'junction');
      await mkdir(join(root, 'mixed/.n8n/CusTom'), { recursive: true });
      await mkdir(join(root, 'hardlink/.n8n'), { recursive: true });
      await writeFile(join(root, 'external'), 'private');
      await link(join(root, 'external'), join(root, 'hardlink/.n8n/config'));
      await mkdir(join(root, 'nested/tmp/root'), { recursive: true });
      await symlink(bin, join(root, 'nested/tmp/root/link'), 'junction');
      for (const folder of ['bad', 'link', 'mixed', 'hardlink', 'nested', 'delimiter']) {
        const get = vi.fn();
        const sidecar = startSidecar({
          runtime: { ...runtime, node: process.execPath, cli: join(bin, 'n8n'),
            extensions: folder === 'delimiter' ? bin + ';' + root : undefined },
          vault: { get, put: vi.fn() }, slots: 1, profile: join(root, folder), onStatus: () => {},
        });
        try {
          await vi.waitFor(() => expect(sidecar.status().reason).toBe(folder === 'delimiter' ? 'component' : 'profile'));
          expect(get).not.toHaveBeenCalled();
        } finally { await sidecar.close(); }
      }
      expect(await readFile(join(root, 'external'), 'utf8')).toBe('private');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it('accepts only the bundled node entry points and refuses nested or linked extensions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-extensions-'));
  try {
    for (const file of extensionFiles) await writeFile(join(dir, file), file === 'package.json' ? '{"type":"commonjs"}' : 'fixture');
    await validateExtensions(dir);
    for (const extra of ['Extra.node.js', 'Secret.credentials.js', 'node_modules']) {
      await mkdir(join(dir, extra));
      await expect(validateExtensions(dir)).rejects.toThrow();
      await rm(join(dir, extra), { recursive: true });
    }
    const target = join(dir, extensionFiles[0]!);
    await rm(target);
    await symlink(dir, target, 'junction');
    await expect(validateExtensions(dir)).rejects.toThrow('Untrusted');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('rejects a resume without the exact local origin, path and signature before making a request', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const api = new N8nApi(4032, 'a', 'b', new AbortController().signal, request);
  const base = 'http://127.0.0.1:4032/webhook-waiting/12';
  const query = '?signature=' + '1'.repeat(64);
  for (const url of [base, base + '?signature=a', base + query + '&extra=1', base.replace('4032', '4033') + query,
    base.replace('/12', '/13') + query, base.replace('127.0.0.1', 'example.invalid') + query]) {
    await expect(api.resume('12', url, 'id')).rejects.toThrow('Invalid resume URL');
  }
  expect(request).not.toHaveBeenCalled();
});


it('detaches a partially registered engine before reconnecting to a fresh child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-recovery-'));
  const connections: N8nApi[] = [];
  const vault = new Map<string, string>();
  let attached: N8nApi | undefined;
  let conflict = false;
  const disconnected = vi.fn(() => { attached = undefined; });
  const healthy = vi.spyOn(N8nApi.prototype, 'healthy').mockResolvedValue(true);
  const connect = vi.spyOn(N8nApi.prototype, 'connect').mockResolvedValue(undefined);
  let engine: ReturnType<typeof startSidecar> | undefined;
  try {
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'n8n'), '');
    await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
    engine = startSidecar({
      runtime: { ...runtime, cli: join(bin, 'n8n'), node: await realpath(process.execPath),
        launcher: 'process.on("message", () => {});' },
      vault: { get: async name => vault.get(name), put: async (name, value) => vault.set(name, value) },
      slots: 1, profile: join(root, 'profile'), onStatus() {}, onDisconnect: disconnected,
      async onReady(api) {
        if (attached) conflict = true;
        attached = api;
        connections.push(api);
        if (connections.length === 1) throw new Error('Interrupted graph registration');
      },
    });
    await vi.waitFor(() => expect(engine?.status().state).toBe('ready'), { timeout: 8000 });
    expect(conflict).toBe(false);
    expect(disconnected).toHaveBeenCalledOnce();
    expect(connections).toHaveLength(2);
    expect(connections[0]).not.toBe(connections[1]);
    expect(engine.api()).toBe(connections[1]);
  } finally {
    await engine?.close();
    connect.mockRestore();
    healthy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
  expect(attached).toBeUndefined();
  expect(disconnected).toHaveBeenCalledTimes(2);
}, 15_000);


it('restores acknowledged capacity on a delayed response and a failed settings transaction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-resize-'));
  const output = join(root, 'state.json');
  const vault = new Map<string, string>();
  const healthy = vi.spyOn(N8nApi.prototype, 'healthy').mockResolvedValue(true);
  const connect = vi.spyOn(N8nApi.prototype, 'connect').mockResolvedValue(undefined);
  let engine: ReturnType<typeof startSidecar> | undefined;
  try {
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'n8n'), '');
    await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
    const launcher = `
      process.on('message', msg => {
        if (msg.type !== 'slots') return;
        require('node:fs').writeFileSync(${JSON.stringify(output)}, String(msg.slots));
        setTimeout(() => process.send({ ...msg, ok: true }), msg.id === 1 ? 520 : 0);
      });`;
    engine = startSidecar({
      runtime: { ...runtime, cli: join(bin, 'n8n'), node: await realpath(process.execPath), launcher },
      vault: { get: async name => vault.get(name), put: async (name, value) => vault.set(name, value) },
      slots: 1, profile: join(root, 'profile'), onStatus() {}, resizeTimeout: 300,
    });
    await vi.waitFor(() => expect(engine?.status().state).toBe('ready'), { timeout: 5000 });
    const commit = vi.fn();
    await expect(engine.resize(3, commit)).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(await readFile(output, 'utf8')).toBe('1');
    expect(engine.status().slots).toBe(1);
    await expect(engine.resize(4, () => { throw new Error('Disk full'); })).rejects.toThrow('Disk full');
    expect(await readFile(output, 'utf8')).toBe('1');
    await engine.resize(2, commit);
    expect(commit).toHaveBeenCalledOnce();
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(engine.status().slots).toBe(2);
    expect(await readFile(output, 'utf8')).toBe('2');
  } finally {
    await engine?.close();
    connect.mockRestore();
    healthy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);
