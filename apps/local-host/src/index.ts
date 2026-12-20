import { mkdir, readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { createRedactor, createSessionLogger, logFolders } from '@flow/logging';
import { companyCa, localServerUrl, type AgentServiceState } from '@flow/shared';
import { pushSecrets } from './guest.js';
import { keychainStore } from './secrets.js';
import { startLocalServer } from './server.js';
import { createSupervisor } from './supervisor.js';
import { limaDriver } from './vm.js';

export { pushSecrets, guestSecrets } from './guest.js';
export { launchAgentPlist, launchctl, serviceLabel, agentLabel, type AgentPlist, type Exec } from './launchd.js';
export { keychainStore, memoryStore, type SecretStore } from './secrets.js';
export { startLocalServer, type LocalControl } from './server.js';
export { createSupervisor, LocalError, type Supervisor, type SupervisorOptions, type Logger } from './supervisor.js';
export { limaConfig, limaDriver, instanceName, type VmDriver, type VmSpec, type VmState, type PinnedImage } from './vm.js';

const pinnedImage = z.strictObject({ location: z.url({ protocol: /^https$/ }).max(1024), digest: z.string().regex(/^sha(?:256|512):[0-9a-f]{64,128}$/) });
/**
 * Written by the desktop next to the plist (state/local/spec.json): what versions.json pins for
 * this release. Paths and digests only, no secrets.
 */
export const localSpec = z.strictObject({
  version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/),
  /** An id of the pinned versions; a change means an update of the VM. */
  pins: z.string().regex(/^[0-9a-f]{64}$/),
  images: z.strictObject({ aarch64: pinnedImage, x86_64: pinnedImage }),
  server: localServerUrl,
  guestPort: z.int().min(1).max(65535),
  provision: z.array(z.string().max(65_536)).max(16),
});
export type LocalSpec = z.infer<typeof localSpec>;

const required = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error('Missing ' + name);
  return resolve(value);
};

/** GET /v1/health of the core over its own certificate authority, with a short timeout. */
export function healthProbe(server: string, ca: () => Promise<string | undefined>) {
  return async () => {
    const authority = await ca();
    if (!authority) return false;
    companyCa.parse(authority);
    return new Promise<boolean>(done => {
      const req = request(new URL('v1/health', server), { method: 'GET', ca: authority, timeout: 5_000 }, res => {
        res.resume();
        done(res.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => done(false));
      req.end();
    });
  };
}

/**
 * Entry point of flow-local, the launchd agent of the local server. FLOW_HOME is the user's
 * ~/.flow; FLOW_LOCAL_LIMACTL and FLOW_LOCAL_KEYCHAIN are the pinned Lima and the keychain
 * helper inside the bundle; state/local/spec.json says what to run.
 */
export async function main(env = process.env) {
  // A signed build's plist cannot name the user's folder, so ~/.flow is the default.
  const home = env.FLOW_HOME ? resolve(env.FLOW_HOME) : join(homedir(), '.flow');
  const local = join(home, 'state', 'local');
  // launchd may stop the agent at any moment, even during start: the handlers come first and
  // undo whatever has been set up so far.
  const undo: (() => Promise<void>)[] = [];
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    for (const step of undo.reverse()) await step().catch(() => undefined);
  })();
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  const spec = localSpec.parse(JSON.parse(await readFile(join(local, 'spec.json'), 'utf8')));
  for (const name of logFolders) await mkdir(join(home, 'logs', name), { recursive: true, mode: 0o700 });
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  undo.push(() => logger.close());
  try {
    const secrets = keychainStore({ helper: required(env, 'FLOW_LOCAL_KEYCHAIN') });
    const driver = limaDriver({ limactl: required(env, 'FLOW_LOCAL_LIMACTL'), home: join(home, 'state', 'vm') });
    // TODO(S6-05): the agent service reports its own state; until then it is not installed.
    const agent: AgentServiceState = { state: 'stopped', login: 'signed-out', computerUse: false };
    const supervisor = createSupervisor({
      driver, secrets, logger, stateFile: join(local, 'state.json'), pins: spec.pins, server: spec.server,
      spec: resources => ({ resources, images: spec.images, ports: [{ guest: spec.guestPort, host: Number(new URL(spec.server).port) }], provision: spec.provision }),
      pushSecrets,
      probe: healthProbe(spec.server, () => secrets.get('local-ca')),
      agent: () => agent,
    });
    undo.push(() => supervisor.close());
    const server = await startLocalServer({
      socket: join(local, 'host.sock'), logger,
      control: {
        version: spec.version, secrets,
        status: () => supervisor.status(),
        enable: (resources, mirror) => supervisor.enable(resources, mirror),
        disable: erase => supervisor.disable(erase),
        resize: resources => supervisor.resize(resources),
      },
    });
    undo.push(() => server.close());
    logger.log('info', 'local.ready', 'Служба локального сервера запущена', { source: 'local-host', data: { version: spec.version } });
    if (!stopping) await supervisor.start();
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
