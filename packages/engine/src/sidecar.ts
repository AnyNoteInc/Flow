import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maxProcessSlots, slotCount, type EngineStatus } from '@flow/shared';
import { validateExtensions } from './extensions.js';
import { identity, N8nApi, ownerEmail, secret, type EngineVault } from './api.js';

export interface Runtime {
  node: string;
  cli: string;
  launcher: string;
  version: string;
  nodeMajor: string;
  extensions?: string;
}
export interface SidecarOptions {
  runtime: Runtime;
  isolated?: 'test' | 'editor';
  profile: string;
  slots: number;
  vault: EngineVault;
  bridge?: { port: number; token: string };
  onStatus: (status: EngineStatus) => void;
  onReady?: (api: N8nApi) => Promise<void>;
  onDisconnect?: () => void;
  resizeTimeout?: number;
  healthInterval?: number;
  startupTimeout?: number;
}

function reserve() {
  const socket = createServer();
  return new Promise<{ port: number; release: () => void }>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      if (!address || typeof address === 'string') {
        socket.close();
        reject(new Error('No loopback socket'));
        return;
      }
      resolve({ port: address.port, release: () => socket.close() });
    });
  });
}
async function ports() {
  const api = await reserve();
  try {
    const broker = await reserve();
    broker.release();
    return [api.port, broker.port] as const;
  } finally { api.release(); }
}

async function prepare(profile: string) {
  for (const folder of [profile, join(profile, '.n8n'), join(profile, 'tmp')]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await lstat(folder)).isDirectory()) throw new Error('Unsafe n8n profile');
  }
  let initialized = false;
  const state = join(profile, '.n8n');
  async function inspect(directory: string) {
    for (const name of await readdir(directory)) {
      const normalized = name.normalize('NFKC').toLowerCase().replace(/[ .]+$/, '');
      if (directory === state) {
        if (['custom', 'nodes', '.env'].includes(normalized)) throw new Error('Untrusted n8n extensions');
        if (['config', 'database.sqlite'].includes(normalized)) initialized = true;
      }
      const path = join(directory, name);
      const info = await lstat(path);
      if (info.isDirectory()) await inspect(path);
      else if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe n8n profile file');
    }
  }
  for (const name of await readdir(profile)) {
    const normalized = name.normalize('NFKC').toLowerCase().replace(/[ .]+$/, '');
    if (['.env', 'node_modules', '.node_modules', '.node_libraries'].includes(normalized)) {
      throw new Error('Untrusted n8n profile');
    }
    if (['components'].includes(normalized) || normalized.startsWith('replay-')) continue;
    const path = join(profile, name);
    const info = await lstat(path);
    if (info.isDirectory()) await inspect(path);
    else if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe n8n profile file');
  }
  return initialized;
}

export function n8nEnvironment(profile: string, runtime: Runtime, slots: number, port: number, broker: number) {
  const local = '127.0.0.1';
  const tmp = join(profile, 'tmp');
  const env: NodeJS.ProcessEnv = {
    HOME: profile, USERPROFILE: profile, TMPDIR: tmp, TMP: tmp, TEMP: tmp, PATH: dirname(runtime.node),
    NODE_ENV: 'production', NODE_USE_SYSTEM_CA: '1', N8N_USER_FOLDER: profile, N8N_PROTOCOL: 'http',
    N8N_HOST: local, N8N_LISTEN_ADDRESS: local, N8N_PORT: String(port),
    N8N_EDITOR_BASE_URL: 'http://' + local + ':' + port, N8N_DISABLE_UI: 'true',
    N8N_RUNNERS_MODE: 'external', N8N_RUNNERS_BROKER_LISTEN_ADDRESS: local,
    N8N_RUNNERS_BROKER_PORT: String(broker), EXECUTIONS_MODE: 'regular',
    N8N_CONCURRENCY_PRODUCTION_LIMIT: String(slots), DB_TYPE: 'sqlite', DB_SQLITE_POOL_SIZE: '2',
    N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_PERSONALIZATION_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false',
    N8N_LICENSE_AUTO_RENEW_ENABLED: 'false', N8N_COMMUNITY_PACKAGES_ENABLED: 'false',
    // The MCP server catalog is fetched from api.n8n.io at start and on a timer: the engine stays on loopback.
    N8N_DISABLED_MODULES: 'mcp-registry',
    N8N_PUBLIC_API_SWAGGERUI_DISABLED: 'true', N8N_BLOCK_ENV_ACCESS_IN_NODE: 'true',
    N8N_BLOCK_FILE_ACCESS_TO_N8N_FILES: 'true', N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: 'true',
    N8N_INSTANCE_OWNER_MANAGED_BY_ENV: 'true', N8N_INSTANCE_OWNER_EMAIL: ownerEmail,
    N8N_INSTANCE_OWNER_FIRST_NAME: 'Flow', N8N_INSTANCE_OWNER_LAST_NAME: 'Local',
    N8N_LOG_LEVEL: 'error', N8N_LOG_OUTPUT: 'console', N8N_GRACEFUL_SHUTDOWN_TIMEOUT: '3',
    EXECUTIONS_DATA_PRUNE: 'true', EXECUTIONS_DATA_MAX_AGE: '168',
    NODES_INCLUDE: JSON.stringify(['n8n-nodes-base.webhook', 'n8n-nodes-base.noOp', 'n8n-nodes-base.if',
      'n8n-nodes-base.respondToWebhook', 'n8n-nodes-base.wait', 'n8n-nodes-base.set',
      'CUSTOM.flowAgent', 'CUSTOM.flowApproval', 'CUSTOM.flowWorktree', 'CUSTOM.flowWait', 'CUSTOM.flowMessage', 'CUSTOM.flowStep',
      'CUSTOM.flowBrowser']),
  };
  if (runtime.extensions) env.N8N_CUSTOM_EXTENSIONS = runtime.extensions;
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return env;
}

type Reason = NonNullable<EngineStatus['reason']>;
export function startSidecar(options: SidecarOptions) {
  const { runtime, profile, vault } = options;
  let slots = slotCount.parse(options.slots);
  let resizeId = 0;
  let connectedChild: ChildProcess | undefined;
  let invalidate: (() => void) | undefined;
  let sizing = false;
  function resizeProcess(target: ChildProcess, value: number) {
    return new Promise<void>((resolve, reject) => {
      const id = ++resizeId;
      const timer = setTimeout(failed, options.resizeTimeout ?? 5000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        target.off('message', receive);
        target.off('exit', failed);
        if (ok) resolve();
        else reject(new Error('Cannot resize n8n'));
      }
      function failed() { finish(false); }
      function receive(reply: unknown) {
        if (reply && typeof reply === 'object' && 'type' in reply && reply.type === 'slots' &&
          'id' in reply && reply.id === id) finish('ok' in reply && reply.ok === true &&
            'slots' in reply && reply.slots === value);
      }
      target.on('message', receive);
      target.once('exit', failed);
      try { target.send({ type: 'slots', id, slots: value }, error => { if (error) failed(); }); }
      catch { failed(); }
    });
  }
  let status: EngineStatus = { state: 'starting', version: runtime.version, slots };
  const lifetime = new AbortController();
  let child: ChildProcess | undefined;
  let connection: N8nApi | undefined;
  let attempts = 0;
  const report = (state: EngineStatus['state'], reason?: Reason) => {
    status = { state, version: runtime.version, slots, ...(reason ? { reason } : {}) };
    options.onStatus({ ...status });
  };

  async function supervise() {
    while (!lifetime.signal.aborted) {
      const generation = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, generation.signal]);
      let reason: Reason = 'component';
      let exited: Promise<void> | undefined;
      let startedAt = 0;
      let attaching = false;
      try {
        if (!attempts) report('starting');
        if (!(await lstat(runtime.node)).isFile() || !(await lstat(runtime.cli)).isFile()) {
          throw new Error('Missing component');
        }
        const manifest = JSON.parse(await readFile(join(dirname(runtime.cli), '..', 'package.json'), 'utf8'));
        if (manifest.version !== runtime.version) throw new Error('Unexpected n8n version');
        const extensions = runtime.extensions;
        if (extensions !== undefined) await validateExtensions(extensions);
        reason = 'profile';
        const initialized = await prepare(profile);
        if (initialized && options.isolated) throw new Error('Expected an empty profile');
        reason = 'storage';
        const owner = await identity(vault, initialized);
        reason = 'boot';
        const [port, broker] = await ports();
        const gate = secret();
        const proof = secret();
        const api = new N8nApi(port, gate, proof, signal);
        signal.throwIfAborted();
        const initialSlots = slots;
        const env = n8nEnvironment(profile, runtime, slots, port, broker);
        if (options.isolated) {
          const test = options.isolated === 'test';
          Object.assign(env, { N8N_MCP_MANAGED_BY_ENV: 'true', N8N_DISABLE_UI: String(test),
            N8N_MCP_ACCESS_ENABLED: String(test), N8N_MCP_PREFERENCES_ENABLED: 'false', N8N_MCP_BUILDER_ENABLED: String(test) });
        }
        const processHandle = spawn(runtime.node, ['-e', runtime.launcher], {
          cwd: dirname(runtime.node), windowsHide: true, env,
          // Do not log arbitrary dependency messages. They can contain user input or credentials.
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child = processHandle;
        exited = new Promise<void>(resolve => {
          const stop = () => { generation.abort(); resolve(); };
          processHandle.once('exit', stop);
          processHandle.once('error', () => { generation.abort(); if (!processHandle.pid) resolve(); });
        });
        processHandle.on('message', message => {
          if (message === 'incompatible') { reason = 'component'; generation.abort(); }
        });
        processHandle.send({ ...owner, cli: runtime.cli, gate, proof, version: runtime.version,
          nodeMajor: runtime.nodeMajor, bridge: options.bridge, isolated: !!options.isolated, maxSlots: maxProcessSlots }, error => { if (error) generation.abort(); });
        const deadline = Date.now() + (options.startupTimeout ?? 70_000);
        while (!await api.healthy()) {
          if (Date.now() >= deadline) throw new Error('Startup timeout');
          await delay(200, undefined, { signal });
        }
        await api.connect(vault, owner, options.isolated);
        signal.throwIfAborted();
        let applied = initialSlots;
        while (applied !== slots) {
          applied = slots;
          await resizeProcess(processHandle, applied);
          signal.throwIfAborted();
        }
        connectedChild = processHandle;
        invalidate = () => generation.abort();
        attaching = true;
        await options.onReady?.(api);
        signal.throwIfAborted();
        connection = api;
        startedAt = Date.now();
        report('ready');
        reason = 'health';
        let failures = 0;
        while (!signal.aborted) {
          await delay(options.healthInterval ?? 5000, undefined, { signal });
          failures = await api.healthy() ? 0 : failures + 1;
          if (failures >= 3) break;
        }
      } catch {
        // Only the coarse phase is safe to forward.
      } finally {
        generation.abort();
        connectedChild = undefined;
        invalidate = undefined;
        connection = undefined;
        // Registration may have attached the run queue before activation failed.
        if (attaching) options.onDisconnect?.();
        if (child && exited && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          const force = setTimeout(() => child?.kill('SIGKILL'), 6000);
          await exited;
          clearTimeout(force);
        }
        child = undefined;
      }
      if (lifetime.signal.aborted) break;
      if (startedAt && Date.now() - startedAt > 120_000) attempts = 0;
      if (options.isolated || reason === 'storage' || reason === 'profile' || reason === 'component' || attempts >= 3) {
        report(reason === 'component' ? 'unavailable' : 'failed', reason);
        return;
      }
      report('recovering', reason);
      await delay(500 * 2 ** attempts++, undefined, { signal: lifetime.signal }).catch(() => {});
    }
  }
  const done = supervise();
  /** S7-09: hands the tokens of waiting browser steps back to n8n, so that their executions can be resumed. */
  function restoreTokens(tokens: string[]) {
    const target = connectedChild;
    if (!target || tokens.some(token => !/^[0-9a-f]{64}$/.test(token)) || tokens.length > 256) return Promise.reject(new Error('Cannot restore'));
    return new Promise<void>((resolve, reject) => {
      const id = ++resizeId;
      const timer = setTimeout(() => finish(false), options.resizeTimeout ?? 5000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        target!.off('message', receive);
        if (ok) resolve();
        else reject(new Error('Cannot restore'));
      }
      function receive(reply: unknown) {
        if (reply && typeof reply === 'object' && 'type' in reply && reply.type === 'tokens' && 'id' in reply && reply.id === id)
          finish('ok' in reply && reply.ok === true);
      }
      target.on('message', receive);
      try { target.send({ type: 'tokens', id, tokens }, error => { if (error) finish(false); }); }
      catch { finish(false); }
    });
  }
  return {
    status: () => ({ ...status }),
    api: () => connection,
    pid: () => child?.pid,
    restoreTokens,
    restart() {
      if (!connection || !invalidate || sizing || lifetime.signal.aborted || options.isolated) throw new Error('Cannot restart');
      invalidate();
    },
    async resize(limit: number, commit?: () => void) {
      slotCount.parse(limit);
      if (sizing || lifetime.signal.aborted) throw new Error('Cannot resize');
      if (slots === limit) { commit?.(); return; }
      const target = connectedChild;
      sizing = true;
      try {
        if (target) {
          await resizeProcess(target, limit);
          if (target !== connectedChild || lifetime.signal.aborted) throw new Error('Engine restarted');
        }
        commit?.();
        slots = limit;
      } catch (error) {
        // A lost acknowledgement may follow a successful change. Verify the
        // prior limit even if the primary request timed out. Recycle an
        // unresponsive generation rather than running with an unknown limit.
        if (target && target === connectedChild && !lifetime.signal.aborted) {
          try { await resizeProcess(target, slots); }
          catch { if (target === connectedChild) invalidate?.(); }
        }
        throw error;
      } finally { sizing = false; }
      status = { ...status, slots };
      options.onStatus({ ...status });
    },
    async close() {
      lifetime.abort();
      await done;
      report('stopped');
    },
  };
}
export type Sidecar = ReturnType<typeof startSidecar>;
