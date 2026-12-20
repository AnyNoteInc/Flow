import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openRelayQueue } from '@flow/db';
import { createRedactor, createSessionLogger, logFolders } from '@flow/logging';
import { relayConfig } from '@flow/shared';
import { fileSecrets } from '@flow/config';
import { startRelay } from './server.js';

export { startRelay, type Relay, type RelayLogger } from './server.js';
export { fileSecrets, type SecretProvider } from '@flow/config';
export { parse, verify } from './adapters.js';

/**
 * Entry point of the relay process. Everything comes from the environment:
 * FLOW_HOME (queue in state/relay.db, logs in logs/), FLOW_RELAY_CONFIG (JSON),
 * FLOW_SECRETS (folder of secret files) and FLOW_MIGRATIONS (folder with relay migrations).
 */
export async function main(env = process.env) {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error('Missing ' + name);
    return resolve(value);
  };
  const home = required('FLOW_HOME');
  // The relay owns its FLOW_HOME on the server: queue in state/, session logs in logs/sessions.
  for (const folder of ['state', 'logs', ...logFolders.map(name => join('logs', name))]) await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
  const config = relayConfig.parse(JSON.parse(await readFile(required('FLOW_RELAY_CONFIG'), 'utf8')));
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  const queue = openRelayQueue(join(home, 'state', 'relay.db'), {
    migrationsFolder: required('FLOW_MIGRATIONS'), consumers: config.consumers.map(item => item.consumer), brokered: config.consumers.some(item => item.broker),
  });
  let relay;
  try {
    relay = await startRelay({ config, queue, secrets: fileSecrets(required('FLOW_SECRETS')), logger, protect: value => redactor.protect(value) });
  } catch (error) {
    queue.close();
    throw error;
  }
  logger.log('info', 'relay.ready', 'Relay принимает события', { source: 'relay', data: { port: relay.port } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await relay.close();
    queue.close();
    await logger.close();
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  return { port: relay.port, stop };
}
