import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileSecrets } from '@flow/config';
import { openTeamStore, type TeamStore } from '@flow/db';
import { EngineResponseError, n8nEngine, remoteN8n } from '@flow/engine';
import { createRedactor, createSessionLogger, logFolders } from '@flow/logging';
import { teamServerConfig, type TeamServerConfig } from '@flow/shared';
import { agentPool } from './agents.js';
import { startNodeBridge } from './bridge.js';
import { publications } from './publications.js';
import { relayClient, relayTransport, teamTriggers } from './relay.js';
import { runRetentionMs, teamRuns } from './runs.js';
import { teamInbox } from './inbox.js';
import { teamOverviews } from './overview.js';
import { sealer } from './seal.js';
import { supportArchive } from './support.js';
import { startTeamServer, type TeamLogger } from './server.js';

export { startTeamServer, type TeamServer, type TeamLogger } from './server.js';
export { publications, PublicationError, type Publications } from './publications.js';
export { agentPool, type AgentPool, type AgentHostEndpoint } from './agents.js';
export { teamRuns, StepError, type TeamRuns } from './runs.js';
export { startNodeBridge } from './bridge.js';
export { teamInbox, type TeamInboxService } from './inbox.js';
export { sealer } from './seal.js';
export { teamOverviews, type TeamOverviews } from './overview.js';
export { supportArchive, secretRefs } from './support.js';
export { relayClient, relayTransport, teamTriggers, eventSummary, dueSlot, type RelayClient, type TeamTriggers } from './relay.js';

export const serverVersion = '0.1.0';
const required = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error('Missing ' + name);
  return resolve(value);
};
/** The server's FLOW_HOME uses the same layout as ~/.flow: workflows/, logs/, state/team.db. */
async function prepare(env: NodeJS.ProcessEnv) {
  const home = required(env, 'FLOW_HOME');
  for (const folder of ['state', 'workflows', 'logs', ...logFolders.map(name => join('logs', name))]) await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
  const store = openTeamStore(join(home, 'state', 'team.db'), { migrationsFolder: required(env, 'FLOW_MIGRATIONS') });
  return { home, store };
}
async function readConfig(env: NodeJS.ProcessEnv) {
  return teamServerConfig.parse(JSON.parse(await readFile(required(env, 'FLOW_TEAM_CONFIG'), 'utf8')));
}
/** The status n8n reports for an execution; undefined when n8n no longer knows it. */
export function executionStatus(api: Pick<ReturnType<typeof remoteN8n>, 'request'>) {
  return async (id: string) => {
    if (!/^[1-9]\d{0,18}$/.test(id)) return undefined;
    try {
      const found = await api.request('GET', 'executions/' + id) as { id?: unknown; status?: unknown };
      // Only a 404 means n8n no longer knows the execution; an unexpected answer is an error, not an end.
      if (String(found?.id) !== id || typeof found.status !== 'string') throw new Error('Unexpected execution answer');
      return found.status;
    } catch (error) {
      if (error instanceof EngineResponseError && error.status === 404) return undefined;
      throw error;
    }
  };
}

/** n8n and agent machines with their secrets resolved; values only ever go to the redactor. */
async function connect(env: NodeJS.ProcessEnv, config: TeamServerConfig, store: TeamStore, logger: TeamLogger, protect: (value: string) => void) {
  const secrets = fileSecrets(required(env, 'FLOW_SECRETS'));
  const apiKey = await secrets.resolve(config.n8n.apiKey);
  protect(apiKey);
  const api = remoteN8n({ origin: config.n8n.origin, apiKey });
  const hosts = await Promise.all((config.agentHosts ?? []).map(async host => {
    const token = await secrets.resolve(host.token);
    protect(token);
    return { id: host.id, origin: host.origin, token };
  }));
  const stateKey = config.stateKey && await secrets.resolve(config.stateKey);
  if (stateKey) protect(stateKey);
  const seal = stateKey ? sealer(stateKey) : undefined;
  // A decision waits for this answer, and a desktop gives up after 15 s: n8n has 5 s to say the
  // run still waits, or the decision is refused as unavailable and nothing is stored (S5-13).
  const quick = remoteN8n({ origin: config.n8n.origin, apiKey, timeoutMs: 5_000 });
  const inbox = seal && teamInbox({ store, sealer: seal, origin: config.n8n.origin, logger, execution: executionStatus(quick) });
  const agents = agentPool(hosts, logger);
  const runs = teamRuns({ store, api, origin: config.n8n.origin, agents, logger, inbox, sealer: seal, execution: executionStatus(api) });
  const overview = teamOverviews({ store, engine: config.engine, agents: hosts.length ? agents : undefined, logger });
  const bridgeToken = config.bridge && await secrets.resolve(config.bridge.token);
  if (bridgeToken !== undefined && bridgeToken.length < 32) throw new Error('The node bridge token is too short');
  if (bridgeToken) protect(bridgeToken);
  let relay;
  if (config.relay) {
    const token = await secrets.resolve(config.relay.token);
    protect(token);
    const ca = config.relay.ca ? await readFile(config.relay.ca) : undefined;
    relay = relayClient(relayTransport({ origin: config.relay.origin, token, ca }));
  }
  return { api, runs, bridgeToken, inbox, overview, relay };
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
  let bridge: Awaited<ReturnType<typeof startNodeBridge>> | undefined;
  let resumer: NodeJS.Timeout | undefined;
  let triggers: ReturnType<typeof teamTriggers> | undefined;
  try {
    const { api, runs, bridgeToken, inbox, overview, relay } = await connect(env, config, store, logger, value => redactor.protect(value));
    const recovered = store.recover();
    const lost = store.recoverSteps();
    if (lost) logger.log('warn', 'team.run.interrupted', 'Шаги, прерванные перезапуском ядра: их прогоны помечены прерванными', { source: 'team-server', data: { count: lost } });
    store.pruneRuns(runRetentionMs);
    // Runs recorded but never bound before a crash cannot start any more (S5-10).
    store.abandonRuns(0);
    if (recovered) logger.log('warn', 'team.publish.interrupted', 'Незавершённые публикации помечены как неудачные', { source: 'team-server', data: { count: recovered } });
    server = await startTeamServer({ config, store, logger, version: serverVersion, inbox, overview, relay,
      publications: publications({ store, engine: n8nEngine(api), home }) });
    // Decisions whose resume did not reach n8n (a restart, n8n busy) are retried until confirmed.
    // Open runs follow n8n, so desktops see them end (S5-10).
    void runs.refresh().catch(() => undefined);
    resumer = setInterval(() => {
      if (inbox) void inbox.resume();
      void runs.refresh().catch(() => undefined);
    }, 10_000);
    resumer.unref();
    if (inbox) void inbox.resume();
    if (config.bridge && bridgeToken) bridge = await startNodeBridge({ host: config.bridge.host, port: config.bridge.port, token: bridgeToken, runs, logger });
    // Relay events and schedules start team workflows while every desktop is closed (S5-15).
    triggers = teamTriggers({ store, logger, relay, dispatch: (workflowId, start) => runs.dispatch(workflowId, start) });
    triggers.start();
  } catch (error) {
    await triggers?.close();
    await server?.close();
    store.close();
    await logger.close();
    throw error;
  }
  logger.log('info', 'team.ready', 'Сервер команды принимает запросы', { source: 'team-server',
    data: { port: server.port, bridge: bridge?.port ?? null, agentHosts: config.agentHosts?.length ?? 0, relay: !!config.relay } });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(resumer);
    await triggers?.close();
    await bridge?.close();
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
export async function admin(env: NodeJS.ProcessEnv, command: 'enroll-code' | 'devices' | 'revoke' | 'revoke-codes' | 'run' | 'release' | 'support',
  argument: string) {
  const config = await readConfig(env);
  const { home, store } = await prepare(env);
  try {
    if (command === 'support') {
      // The archive reads the logs through a redactor that knows every secret of the config (S5-11).
      const redactor = createRedactor();
      const logger = createSessionLogger(home, { redactor, deferRetention: true });
      try {
        const archive = await supportArchive({ home, config, secrets: fileSecrets(required(env, 'FLOW_SECRETS')), redactor,
          devices: () => store.devices(), version: serverVersion });
        logger.log('info', 'team.support.created', 'Архив поддержки сервера собран', { source: 'team-server',
          data: { lines: archive.lines, sessions: archive.sessions } });
        return archive.path;
      } finally { await logger.close(); }
    }
    if (command === 'run') {
      // The administrator's start of a run is audited in the server's own log.
      const redactor = createRedactor();
      const logger = createSessionLogger(required(env, 'FLOW_HOME'), { redactor });
      try {
        const { runs } = await connect(env, config, store, logger, value => redactor.protect(value));
        const started = await runs.dispatch(argument);
        // Workflow ids are shared by the whole team: the administrator sees whose copy runs (S5-14).
        const owner = store.publication(argument)?.owner;
        return JSON.stringify({ ...started, owner: owner ? store.userName(owner) ?? null : null });
      } finally { await logger.close(); }
    }
    if (command === 'release') {
      // Frees an id another user took first: its copies in n8n go inactive, its record and runs go.
      const redactor = createRedactor();
      const logger = createSessionLogger(required(env, 'FLOW_HOME'), { redactor });
      try {
        const existing = store.publication(argument);
        if (!existing) return 'not found';
        const { api } = await connect(env, config, store, logger, value => redactor.protect(value));
        await n8nEngine(api).clear(argument);
        const result = store.releasePublication(argument);
        if (result === 'released') {
          await rm(join(home, 'workflows', argument + '.json'), { force: true });
          logger.log('warn', 'team.publication.released', 'Администратор освободил идентификатор процесса', { source: 'team-server',
            data: { workflow: argument, owner: existing.owner } });
        }
        return result;
      } finally { await logger.close(); }
    }
    if (command === 'enroll-code') return store.issueCode({ id: store.userId(argument), name: argument }, config.enrollmentHours);
    if (command === 'devices') return JSON.stringify(store.devices(), null, 2);
    if (command === 'revoke') return store.revoke(argument) ? 'revoked' : 'not found';
    return String(store.revokeCodes(argument));
  } finally { store.close(); }
}
