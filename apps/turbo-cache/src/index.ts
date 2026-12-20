import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileSecrets } from '@flow/config';
import { createRedactor, createSessionLogger, logFolders } from '@flow/logging';
import { turboCacheConfig } from '@flow/shared';
import { startTurboCache } from './server.js';

export { startTurboCache, type TurboCache, type CacheLogger } from './server.js';

/**
 * Entry point of the shared Turborepo cache (S5-12). FLOW_HOME (artifacts in
 * state/turbo-cache, logs in logs/), FLOW_TURBO_CACHE_CONFIG (JSON) and FLOW_SECRETS
 * (folder of secret files) come from the environment.
 */
export async function main(env = process.env) {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error('Missing ' + name);
    return resolve(value);
  };
  const home = required('FLOW_HOME');
  for (const folder of ['state', 'logs', ...logFolders.map(name => join('logs', name))]) await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
  const config = turboCacheConfig.parse(JSON.parse(await readFile(required('FLOW_TURBO_CACHE_CONFIG'), 'utf8')));
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  let cache;
  try {
    cache = await startTurboCache({ config, folder: join(home, 'state', 'turbo-cache'), secrets: fileSecrets(required('FLOW_SECRETS')),
      logger, protect: value => redactor.protect(value) });
  } catch (error) {
    await logger.close();
    throw error;
  }
  logger.log('info', 'cache.ready', 'Кэш Turborepo принимает запросы', { source: 'turbo-cache', data: { port: cache.port } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await cache.close();
    await logger.close();
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  return { port: cache.port, stop };
}
