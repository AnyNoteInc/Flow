import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { computerServerName, desktopBundles, type DesktopBundle } from '@flow/shared';

/**
 * S8-08: Computer Use is the one that ships with Codex: the runtime inside OpenAI's signed application. Flow starts it
 * where it lies and copies nothing. The signature seals every file of the application, scripts of the runtime included.
 */
const run = promisify(execFile);
const requirement = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
  ' and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"';
export const computerSignatureArgs = (bundle: string) => ['--verify', '--strict', '--test-requirement', requirement, bundle];

const runtimeRoot = (bundle: string) => join(bundle, 'Contents/Resources/cua_node');
const [node, repl, server, service] = ['bin/node', 'bin/node_repl', 'lib/node_modules/@oai/cua-repl/bin/cua-repl.mjs',
  'lib/node_modules/@oai/sky/Codex Computer Use.app'] as const;

export type ComputerRuntime = { bundle: DesktopBundle; version: string };
/** Why there is no Computer Use here: another system, no application, one without the runtime, or a changed one. */
export type ComputerMissing = 'platform' | 'app' | 'runtime' | 'signature';
interface Probe { platform?: NodeJS.Platform; bundles?: readonly DesktopBundle[]; root?: string; verify?: (bundle: string) => Promise<unknown>; version?: (bundle: string) => Promise<string> }

/** Finds the application and checks it. The result holds until a file it depends on changes, but no longer than ten minutes. */
export function createComputerRuntime({ platform = process.platform, bundles = desktopBundles, root = '',
  verify = bundle => run('/usr/bin/codesign', computerSignatureArgs(bundle), { timeout: 60_000, env: { PATH: '/usr/bin:/bin' } }),
  version = async bundle => (await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(bundle, 'Contents/Info.plist')], { timeout: 5000 })).stdout.trim(),
}: Probe = {}) {
  let known: { key: string; until: number; found: ComputerRuntime } | undefined;
  // Two askers share one check.
  let checking: Promise<ComputerRuntime | ComputerMissing> | undefined;

  async function mark(bundle: string) {
    const parts: string[] = [];
    for (const name of ['Contents/Info.plist', 'Contents/_CodeSignature/CodeResources', ...[node, repl, server, service + '/Contents/Info.plist'].map(file => join('Contents/Resources/cua_node', file))]) {
      const path = join(bundle, name);
      const info = await lstat(path);
      // Nothing on the way to a program may be a link to somewhere else.
      if (!info.isFile() || await realpath(path) !== path) throw new Error('link');
      parts.push([info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':'));
    }
    return parts.join('|');
  }
  async function find(): Promise<ComputerRuntime | ComputerMissing> {
    if (platform !== 'darwin') return 'platform';
    let missing: ComputerMissing = 'app';
    for (const bundle of bundles) {
      const place = root + bundle;
      if (!(await lstat(place).catch(() => undefined))?.isDirectory()) continue;
      let key: string;
      try { key = await mark(place); } catch { if (missing === 'app') missing = 'runtime'; continue; }
      if (known?.found.bundle === bundle && known.key === key && known.until > Date.now()) return known.found;
      try {
        await verify(place);
        const found = { bundle, version: (await version(place)).slice(0, 40) };
        // An update that ran meanwhile would have changed what was checked.
        if (await mark(place) !== key) throw new Error('changed');
        known = { key, found, until: Date.now() + 600_000 };
        return found;
      } catch { missing = 'signature'; }
    }
    known = undefined;
    return missing;
  }
  return { find: () => checking ??= find().finally(() => { checking = undefined; }) };
}

/**
 * The runtime as an MCP server of one app-server, the way the ChatGPT app starts it. It goes on the command line and not
 * into config.toml: only a conversation that may use the computer gets it. Codex asks nothing about its tools: the
 * runtime itself asks about every app, and the core answers.
 */
export function computerSettings(bundle: DesktopBundle, home: string, binary: string) {
  const root = runtimeRoot(bundle), modules = join(root, 'lib/node_modules'), text = JSON.stringify;
  const environment = {
    CUA_REPL_NODE_REPL_PATH: join(root, repl), CUA_REPL_ENABLED_SURFACES: 'computer',
    NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: '1000', NODE_REPL_NODE_MODULE_DIRS: modules, NODE_REPL_NODE_PATH: join(root, node),
    NODE_REPL_TRUSTED_CODE_PATHS: modules, CODEX_HOME: home, CODEX_CLI_PATH: binary, SKY_CUA_SERVICE_PATH: join(root, service),
  };
  return ['-c', 'mcp_servers.' + computerServerName + '={command=' + text(join(root, node)) + ',args=[' + text(join(root, server)) +
    '],enabled_tools=["js","js_reset","turn_ended"]' +
    // A call waits while the person decides about an app: the card lives a quarter of an hour. A runtime that does not
    // start must give up before Flow stops waiting for the servers of the thread (45 s), so that the chat goes on without it.
    ',startup_timeout_sec=20,tool_timeout_sec=1800,default_tools_approval_mode="approve"' +
    ',env={' + Object.entries(environment).map(([key, value]) => key + '=' + text(value)).join(',') + '}}'];
}

/** The Codex permission profile of a chat with Computer Use. */
export const chatProfile = 'flow-chat';
/**
 * The agent drives the runtime with JavaScript of its own, and the read-only mode of Codex lets that code read the whole
 * disk. Here it reads the runtime, what macOS needs to run a program, and the empty folder of the chat: no home folder,
 * no FLOW_HOME, nothing other programs keep in the shared temporary folders. It writes nowhere and has no network.
 */
export function chatFiles(bundle: DesktopBundle, cwd: string) {
  const folder = realpathSync(cwd);
  const rules: Record<string, string | Record<string, string>> = { ':minimal': 'read', '/System': 'read', [runtimeRoot(bundle)]: 'read' };
  for (const shared of ['/private/tmp', '/private/var/tmp', '/private/var/folders']) {
    // Codex refuses a folder inside a closed one: a test profile may lie in the temporary folder.
    const step = relative(shared, folder);
    if (step.startsWith('..') || isAbsolute(step)) rules[shared] = 'deny';
  }
  rules[':workspace_roots'] = { '.': 'read' };
  return { profile: chatProfile, rules };
}
