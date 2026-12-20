import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileSecrets } from '@flow/config';
import { createRedactor, createSessionLogger, logFolders } from '@flow/logging';
import { agentHostConfig } from '@flow/shared';
import { createAgentHost } from './host.js';
import { startAgentServer } from './server.js';
import { replayThreads } from './threads.js';

export { createAgentHost, HostError, type AgentHost, type ThreadRunner, type HostLogger } from './host.js';
export { startAgentServer, type AgentServer } from './server.js';
export { replayThreads } from './threads.js';

const required = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error('Missing ' + name);
  return resolve(value);
};
function platform() {
  if (process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux') return process.platform;
  throw new Error('Unsupported platform');
}

/**
 * Entry point of an agent machine. FLOW_HOME holds the host's own state, with CODEX_HOME at
 * state/codex (never a person's ~/.codex); FLOW_AGENT_CONFIG is the JSON config; FLOW_SECRETS
 * is the folder of secret files; FLOW_CODEX_VERSION comes from versions.json; FLOW_REPLAY is the
 * recorded transcript for replay mode.
 */
export async function main(env = process.env) {
  const config = agentHostConfig.parse(JSON.parse(await readFile(required(env, 'FLOW_AGENT_CONFIG'), 'utf8')));
  // TODO(open-question-2): live mode runs `codex app-server` under the service account
  // (device-code login) once it is decided which code may reach Codex.
  if (config.mode !== 'replay') throw new Error('Only replay mode is available');
  const version = env.FLOW_CODEX_VERSION;
  if (!version || !/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(version)) throw new Error('Missing FLOW_CODEX_VERSION');
  const home = required(env, 'FLOW_HOME');
  const codexHome = join(home, 'state', 'codex');
  const workspace = join(home, 'workspace');
  for (const folder of [codexHome, workspace, ...logFolders.map(name => join(home, 'logs', name))]) await mkdir(folder, { recursive: true, mode: 0o700 });
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  try {
    const token = await fileSecrets(required(env, 'FLOW_SECRETS')).resolve(config.token);
    if (token.length < 32) throw new Error('The agent host token is too short');
    redactor.protect(token);
    const fixture = JSON.parse(await readFile(required(env, 'FLOW_REPLAY'), 'utf8')) as unknown;
    const host = createAgentHost({
      hostId: config.hostId, slots: config.slots, computerUse: config.computerUse, platform: platform(),
      codexVersion: version, mode: config.mode, leaseMs: config.leaseMinutes * 60_000, logger,
      runner: replayThreads({ home: codexHome, cwd: workspace, version, fixture }),
    });
    const server = await startAgentServer({ host, token, logger, listen: config.listen });
    logger.log('info', 'agent.ready', 'Сервис агентов принимает задачи', { source: 'agent-host',
      data: { host: config.hostId, slots: config.slots, computerUse: config.computerUse, mode: config.mode } });
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await server.close();
      await logger.close();
    };
    process.once('SIGTERM', () => void stop());
    process.once('SIGINT', () => void stop());
    return { port: server.port, stop };
  } catch (error) {
    await logger.close();
    throw error;
  }
}
