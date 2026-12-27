import { join, resolve } from 'node:path';
import { app } from 'electron';
import { bundledComponent, cleanLabs, ephemeralProfile, nodeExecutable, obtainComponent, platformId, startSidecar,
  type EngineVault, type Runtime, type Sidecar, type SidecarOptions } from '@flow/engine';
import type { EngineStatus } from '@flow/shared';
import type { SessionLogger } from '@flow/logging';
import { rehearsalCodex } from './codex-binary';
import { SecretError, type Vault } from './secrets';

declare const N8N_VERSION: string;
declare const N8N_NODE: string;
declare const N8N_LAUNCHER: string;
declare const N8N_BASE: string;
declare const N8N_DIGESTS: Record<string, string>;
declare const QA_REPLAY: boolean;
declare const QA_ENGINE_ROOT: string;

interface Options extends Pick<SidecarOptions, 'onReady' | 'onDisconnect' | 'bridge'> {
  home: string;
  slots: number;
  vault: Vault;
  /**
   * S7-09: the test build's file of safeStorage ciphers in FLOW_HOME (test-vault.ts). The n8n profile of the test build
   * then outlasts a restart, as in the real one, so that a browser step goes on in the same execution.
   */
  testVault?: Vault;
  logs: SessionLogger;
  publish: (status: EngineStatus) => void;
}

function systemAccess(vault: Vault): EngineVault {
  const allowed = new Set(['n8n.api', 'n8n.owner', 'n8n.encryption']);
  return {
    async get(name) {
      try {
        const value = await vault.resolve('${secret:' + name + '}', allowed);
        if (typeof value !== 'string') throw new Error('Invalid credential');
        return value;
      } catch (error) {
        if (error instanceof SecretError && error.message === 'missing') return;
        throw error;
      }
    },
    put(name, value) {
      if (!allowed.has(name)) throw new Error('Unknown credential');
      return vault.put(name, value);
    },
  };
}

export function startEngine(options: Options) {
  const { home, slots, vault, logs, publish } = options;
  const root = join(home, 'state', 'n8n');
  const abort = new AbortController();
  // Replay in a development run has no test vault: its n8n profile goes when the app closes, its secrets live in memory.
  const ephemeral = new Map<string, string>();
  let temporary: Awaited<ReturnType<typeof ephemeralProfile>> | undefined;
  let isolatedRuntime: Runtime | undefined;
  // The runtime a lab (the check of a draft) starts from: its own empty profile and no queue (lab.ts).
  // Outside the test profile too since S6-17.3c, where test runs use substitute data.
  let labRuntime: Runtime | undefined;
  let sidecar: Sidecar | undefined;
  let dispose: (() => Promise<void>) | undefined;
  let status: EngineStatus = { version: N8N_VERSION, slots, state: 'starting' };

  function onStatus(next: EngineStatus) {
    const resized = next.slots !== status.slots && status.state === next.state;
    status = next;
    publish(status);
    if (resized) {
      logs.log('info', 'engine.slots', 'Изменён лимит параллельных прогонов', { data: { slots: next.slots } });
      return;
    }
    const severity = next.state === 'failed' ? 'error' : next.state === 'recovering' ? 'warn' : 'info';
    const message = {
      starting: 'Запускаем движок процессов', ready: 'Движок процессов готов', unavailable: 'Компонент n8n недоступен',
      recovering: 'Перезапускаем движок процессов', failed: 'Не удалось запустить движок процессов', stopped: 'Движок процессов остановлен',
    };
    logs.log(severity, 'engine.' + next.state, message[next.state], {
      source: 'n8n', data: { version: next.version, slots: next.slots, reason: next.reason ?? null },
    });
  }

  async function start() {
    const packaged = QA_REPLAY || !!rehearsalCodex;
    const test = packaged || (!app.isPackaged && process.env.FLOW_CODEX_MODE === 'replay');
    const pinned = { version: N8N_VERSION, nodeMajor: N8N_NODE, launcher: N8N_LAUNCHER };
    let runtime: Runtime;
    if ((packaged || !app.isPackaged) && process.env.FLOW_TEST_ENGINE === '0' ||
        packaged && (!QA_ENGINE_ROOT || process.env.FLOW_TEST_ENGINE !== '1') ||
        !app.isPackaged && process.env.FLOW_CODEX_MODE === 'smoke') {
      onStatus({ ...status, state: 'unavailable', reason: 'component' });
      return;
    }
    if (!app.isPackaged || packaged) {
      const packages = packaged ? QA_ENGINE_ROOT : resolve(__dirname, '../../../packages');
      const folder = join(packages, 'engine/.turbo/runtime');
      runtime = {
        ...pinned, node: join(folder, nodeExecutable), cli: join(folder, 'node_modules/n8n/bin/n8n'),
        extensions: join(packages, 'n8n-nodes-flow/dist/extensions'),
      };
    } else {
      const bundled = await bundledComponent(join(process.resourcesPath, 'n8n'), pinned);
      const sha256 = N8N_DIGESTS[platformId];
      if (bundled) runtime = bundled;
      else if (!N8N_BASE || !sha256) {
        onStatus({ ...status, state: 'unavailable', reason: 'component' });
        return;
      } else {
        const component = await obtainComponent({
          ...pinned, root: join(root, 'components'), directoryUrl: N8N_BASE, sha256, signal: abort.signal,
        });
        dispose = component.dispose;
        runtime = component.runtime;
      }
    }
    abort.signal.throwIfAborted();
    labRuntime = runtime;
    if (test) {
      if (packaged && !options.testVault) throw new Error('No test vault');
      await cleanLabs(root);
      if (!options.testVault) temporary = await ephemeralProfile(root, 'replay');
      isolatedRuntime = runtime;
    }
    abort.signal.throwIfAborted();
    const storage = test && !options.testVault ? {
      get: async (name: string) => ephemeral.get(name),
      put: async (name: string, value: string) => { ephemeral.set(name, value); },
    } : systemAccess(test ? options.testVault! : vault);
    sidecar = startSidecar({
      runtime, slots, profile: temporary?.path ?? root, vault: storage, onStatus,
      onReady: options.onReady, onDisconnect: options.onDisconnect, bridge: options.bridge,
    });
  }
  const startup = start().catch(() => {
    if (!abort.signal.aborted) onStatus({ ...status, state: 'failed', reason: 'component' });
  });
  return {
    testRuntime: () => abort.signal.aborted ? undefined : labRuntime,
    status: () => status,
    api: () => sidecar?.api(),
    /** Hands n8n the resume tokens of waiting browser steps after a restart (S7-09). */
    async restoreTokens(tokens: string[]) {
      await startup;
      if (!sidecar || abort.signal.aborted) throw new Error('Engine closed');
      await sidecar.restoreTokens(tokens);
    },
    restartTestEngine() {
      if (!isolatedRuntime || !sidecar || abort.signal.aborted) throw new Error('Unavailable');
      sidecar.restart();
    },
    async resize(limit: number, commit: () => void) {
      await startup;
      if (abort.signal.aborted) throw new Error('Engine closed');
      if (sidecar) await sidecar.resize(limit, commit);
      else { commit(); onStatus({ ...status, slots: limit }); }
    },
    async close() {
      abort.abort();
      await startup;
      await sidecar?.close();
      ephemeral.clear();
      await temporary?.close();
      await dispose?.();
    },
  };
}
