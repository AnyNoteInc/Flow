import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileSecrets } from '@flow/config';
import { openTeamStore } from '@flow/db';
import { n8nEngine, remoteN8n } from '@flow/engine';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { teamServerConfig } from '@flow/shared';
import { publications } from './publications.js';
import { startTeamServer } from './server.js';

export { startTeamServer, type TeamServer, type TeamLogger } from './server.js';
export { publications, PublicationError, type Publications } from './publications.js';

export const serverVersion = '0.1.0';
const required = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error('Missing ' + name);
  return resolve(value);
};
/** The server's FLOW_HOME uses the same layout as ~/.flow: workflows/, logs/, state/team.db. */
async function prepare(env: NodeJS.ProcessEnv) {
  const home = required(env, 'FLOW_HOME');
  for (const folder of ['state', 'workflows', 'logs', join('logs', 'sessions')]) await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
  const store = openTeamStore(join(home, 'state', 'team.db'), { migrationsFolder: required(env, 'FLOW_MIGRATIONS') });
  return { home, store };
}
async function readConfig(env: NodeJS.ProcessEnv) {
  return teamServerConfig.parse(JSON.parse(await readFile(required(env, 'FLOW_TEAM_CONFIG'), 'utf8')));
}

/**
 * Entry point of the team core. FLOW_HOME, FLOW_TEAM_CONFIG (JSON), FLOW_SECRETS (folder
 * of secret files) and FLOW_MIGRATIONS (folder with team migrations) come from the environment.
 */
export async function main(env = process.env) {
  const config = await readConfig(env);
  const { home, store } = await prepare(env);
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  let server;
  try {
    const apiKey = await fileSecrets(required(env, 'FLOW_SECRETS')).resolve(config.n8n.apiKey);
    redactor.protect(apiKey);
    const recovered = store.recover();
    if (recovered) logger.log('warn', 'team.publish.interrupted', 'Незавершённые публикации помечены как неудачные', { source: 'team-server', data: { count: recovered } });
    const engine = n8nEngine(remoteN8n({ origin: config.n8n.origin, apiKey }));
    server = await startTeamServer({ config, store, logger, version: serverVersion, publications: publications({ store, engine, home }) });
  } catch (error) {
    store.close();
    await logger.close();
    throw error;
  }
  logger.log('info', 'team.ready', 'Сервер команды принимает запросы', { source: 'team-server', data: { port: server.port } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.close();
    store.close();
    await logger.close();
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  return { port: server.port, stop };
}

/**
 * Administrator commands. They run as the same application on the same team.db, one at a time.
 * A code is printed once and stored only as a hash; the same name keeps the same user.
 */
export async function admin(env: NodeJS.ProcessEnv, command: 'enroll-code' | 'devices' | 'revoke' | 'revoke-codes', argument: string) {
  const config = await readConfig(env);
  const { store } = await prepare(env);
  try {
    if (command === 'enroll-code') return store.issueCode({ id: store.userId(argument), name: argument }, config.enrollmentHours);
    if (command === 'devices') return JSON.stringify(store.devices(), null, 2);
    if (command === 'revoke') return store.revoke(argument) ? 'revoked' : 'not found';
    return String(store.revokeCodes(argument));
  } finally { store.close(); }
}
