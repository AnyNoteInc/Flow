import { testProfile } from './test-profile.js';
import { parseRecording } from './recording.js';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { deniedApps } from '@flow/shared';
import { installedCache, verifiedComputerPlugin, verifiedComputerCatalog } from '@flow/config';
import { marketplaceRoot, replayTerminalTransport, replayTransport, stdioTransport } from '@flow/codex-client';
import { prepareComputerCatalog } from './catalog.js';
import { createHost } from './host.js';

type Port = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};

const port = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
if (!port) throw new Error('Run the Codex host via utilityProcess');
const settings = z.object({
  FLOW_CODEX_MODE: z.enum(['replay', 'live', 'smoke']),
  FLOW_CODEX_BINARY: z.string().min(1),
  FLOW_CODEX_VERSION: z.string().min(1),
  CODEX_HOME: z.string().min(1),
  HOME: z.string().min(1),
  FLOW_CHAT_CWD: z.string().min(1),
  FLOW_GATEWAY_TOKEN: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  FLOW_USER_HOME: z.string().regex(/^\//).optional(),
  // S7-13: the bundle ids of the running build; a missing or invalid list denies both ids Flow may run under.
  FLOW_OWN_APPS: z.string().max(1024).optional(),
}).parse(process.env);
const version = settings.FLOW_CODEX_VERSION;
const home = settings.CODEX_HOME;
const cwd = settings.FLOW_CHAT_CWD;
const runsHome = join(dirname(home), 'codex-runs');
declare const TEST_WATCH: string;
declare const TEST_QUESTION: string;
declare const TEST_CHAT: string;
declare const TEST_TRANSCRIPT: string;
function recordedWorkflows() {
  const source = readFileSync(join(__dirname, 'workflow-replay.json'));
  return parseRecording(source, TEST_TRANSCRIPT);
}
const identity = settings.FLOW_CODEX_MODE === 'replay' ? testProfile(settings.HOME) : undefined;
const host = createHost({
  cwd, version, home, smoke: settings.FLOW_CODEX_MODE === 'smoke', user: settings.FLOW_USER_HOME,
  ownApps: deniedApps(settings.FLOW_OWN_APPS?.split(',')),
  watchFixture: settings.FLOW_CODEX_MODE === 'replay'
    ? parseRecording(readFileSync(join(__dirname, 'watch-replay.json')), TEST_WATCH) : undefined,
  questionFixture: settings.FLOW_CODEX_MODE === 'replay'
    ? parseRecording(readFileSync(join(__dirname, 'question-replay.json')), TEST_QUESTION) : undefined,
  workflowFixture: settings.FLOW_CODEX_MODE === 'replay'
    ? recordedWorkflows() : undefined,
  verifyComputer: () => settings.FLOW_CODEX_MODE === 'replay' || !!verifiedComputerPlugin(home),
  prepareComputer: settings.FLOW_CODEX_MODE === 'replay' ? async () => 'computer-use' :
    settings.FLOW_CODEX_MODE === 'live' ? () => prepareComputerCatalog(home) : undefined,
  post: message => port.postMessage(message),
  disablePlugins: () => settings.FLOW_CODEX_MODE === 'live' &&
    !![installedCache(home), marketplaceRoot(home)].some(path => lstatSync(path, { throwIfNoEntry: false })) &&
    !verifiedComputerPlugin(home),
  verifyPrepared: name => settings.FLOW_CODEX_MODE === 'replay' ||
    (settings.FLOW_CODEX_MODE === 'live' && verifiedComputerCatalog(home) === name),
  // Process threads outside tests: the employee's own Codex. Gateway tools only with
  // a lease from the core (S6-17.3e4). A sealed thread never loads plugins. A thread
  // with process memory runs in the second CODEX_HOME, which has no plugins (S6-14).
  live: settings.FLOW_CODEX_MODE === 'live' ? (sealed, memory, lease) => stdioTransport({ home: memory ? runsHome : home, cwd,
    ...(lease && { gatewayToken: settings.FLOW_GATEWAY_TOKEN, lease }),
    binary: settings.FLOW_CODEX_BINARY, profile: settings.HOME, credentials: 'keyring',
    disablePlugins: memory || sealed || !![installedCache(home), marketplaceRoot(home)].some(path => lstatSync(path, { throwIfNoEntry: false })) &&
      !verifiedComputerPlugin(home) }) : undefined,
  runs: settings.FLOW_CODEX_MODE === 'live' ? () => stdioTransport({ home: runsHome, cwd, binary: settings.FLOW_CODEX_BINARY,
    profile: settings.HOME, credentials: 'keyring', disablePlugins: true }) : undefined,
  // S7-06: the person's terminals. In tests a stand-in on pipes; otherwise an app-server of their own, without plugins or the gateway.
  terminal: () => settings.FLOW_CODEX_MODE === 'replay' ? replayTerminalTransport()
    : stdioTransport({ home, cwd, binary: settings.FLOW_CODEX_BINARY, profile: settings.HOME, disablePlugins: true,
      credentials: 'ephemeral', bare: true }),
  transport: (disablePlugins, tools) => settings.FLOW_CODEX_MODE === 'replay'
    ? replayTransport(home, version, parseRecording(readFileSync(join(__dirname, 'replay.json')), TEST_CHAT), tools, identity)
    : stdioTransport({ home, cwd, binary: settings.FLOW_CODEX_BINARY, profile: settings.HOME,
      disablePlugins,
      credentials: settings.FLOW_CODEX_MODE === 'live' ? 'keyring' : 'ephemeral',
      gatewayToken: settings.FLOW_CODEX_MODE === 'live' ? settings.FLOW_GATEWAY_TOKEN : undefined }),
});
port.on('message', ({ data }) => { void host.handle(data); });
