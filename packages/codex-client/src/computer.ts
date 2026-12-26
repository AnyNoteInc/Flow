import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { computerPluginName, deniedApps, type ComputerPlugin, type ComputerPluginName } from '@flow/shared';
import { CodexError, type RpcClient } from './rpc.js';

const catalog = 'openai-bundled';
const candidates = ['unified-computer-use', 'computer-use'] satisfies ComputerPluginName[];

// The pinned app-server explicitly labels local plugin runtimes "local".
// Older responses omit this field. Never accept a named remote environment.
export function localRuntime(environmentId: string | null | undefined) {
  return environmentId == null || environmentId === 'local';
}

export function marketplaceRoot(home: string) {
  return join(home, '.tmp', 'bundled-marketplaces', catalog);
}
export function marketplaceFile(home: string) {
  return join(marketplaceRoot(home), '.agents', 'plugins', 'marketplace.json');
}

// Only canonicalize the trusted profile prefix. Canonicalizing paths
// reported by the server would also accept redirected plugin subdirectories.
function catalogHomes(home: string) {
  try { return [...new Set([home, realpathSync(home)])]; }
  catch { return [home]; }
}

/** `ownApps`: the bundle ids of the running build; the discovery thread loads the plugin, so it denies them too (S7-13). */
export async function inspectComputerUse(rpc: RpcClient, home: string, cwd?: string, discover = true,
  ownApps?: readonly string[]): Promise<ComputerPlugin> {
  const { marketplaces } = await rpc.call('plugin/installed', { installSuggestionPluginNames: candidates }, 8000);
  const homes = catalogHomes(home);
  const markets = marketplaces.filter(item => item.name === catalog);
  const [official] = markets;
  const none = { installed: false, enabled: false, blocked: false, mcpReady: false };
  if (!official || markets.length !== 1 || !homes.some(root => official.path === marketplaceFile(root))) return none;
  const plugins = candidates.map(name => official.plugins.find(item => item.name === name && item.id === name + '@' + catalog &&
    item.source.type === 'local' && homes.some(root => item.source.path === join(marketplaceRoot(root), 'plugins', name))));
  const match = plugins.find(item => item?.installed && item.enabled) ??
    plugins.find(item => item?.installed) ?? plugins.find(Boolean);
  if (!match || official.plugins.filter(item => item.name === match.name || item.id === match.id).length !== 1) return none;
  const name = computerPluginName.parse(match.name);
  const blocked = match.installPolicy === 'NOT_AVAILABLE' || match.availability !== 'AVAILABLE' || !!match.disabledReason;
  const current = { name, installed: match.installed, enabled: match.enabled, blocked, version: match.localVersion ?? undefined };
  if (!discover || !match.installed || !match.enabled || blocked) return { ...current, mcpReady: false };
  const serverName = name === 'computer-use' ? 'computer-use' : 'cua_repl';
  const pluginId = match.id;
  // Both the global and per-thread result must identify one local server.
  // A partial page could conceal another entry with the same tool namespace.
  async function metadata(threadId?: string) {
    const { data, nextCursor } = await rpc.call('mcpServerStatus/list', { serverName, ...(threadId && { threadId }) }, 8000);
    const named = data.filter(server => server.name === serverName);
    const [server] = named;
    if (nextCursor || named.length !== 1 || !server || server.pluginId !== pluginId || !localRuntime(server.environmentId) ||
        server.toolsError || server.authStatus === 'notLoggedIn') return;
    return server;
  }
  async function discoverRuntime() {
    const global = await metadata();
    if (!cwd || !global || global.runtimeStatus != null) return global;
    // A cached entry may have no runtime state. Ask an ephemeral thread for
    // metadata only. Never send a turn, call a tool or change plugin settings.
    // It needs the plugins to report the server, so it gets the deny of Flow like every thread with them (S7-13).
    const { thread } = await rpc.call('thread/start', {
      cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      config: { 'features.shell_tool': false, 'features.unified_exec': false, 'features.apps': false,
        'features.memories': false, 'memories.generate_memories': false, 'memories.use_memories': false,
        'web_search': 'disabled', 'features.hooks': false,
        'computer_use.macos.bundle_ids': Object.fromEntries(deniedApps(ownApps).map(id => [id, 'deny'])) },
    }, 8000);
    try { return await metadata(thread.id); }
    finally { await rpc.call('thread/unsubscribe', { threadId: thread.id }, 2500).catch(() => {}); }
  }
  const server = await discoverRuntime().catch(() => undefined);
  const tool = serverName === 'cua_repl' ? 'js' : 'get_app_state';
  const mcpReady = server?.runtimeStatus === 'connected' && !!server.tools?.[tool];
  return { ...current, mcpReady, ...(server?.runtimeStatus === 'disabled' && { serverDisabled: true as const }) };
}

export interface ComputerAction {
  action: 'install' | 'reload';
  prepare: () => Promise<ComputerPluginName>;
  verifyPrepared: (name: ComputerPluginName) => boolean;
  verify: () => boolean;
}

export async function installComputerUse(rpc: RpcClient, home: string, command: ComputerAction & { authorize(): Promise<void> }, cwd?: string,
  ownApps?: readonly string[]) {
  if (command.action === 'reload' && !command.verify()) throw new CodexError('unauthorized');
  const before = await inspectComputerUse(rpc, home, undefined, false);
  if (before.blocked) throw new CodexError('unauthorized');
  if (command.action === 'reload') {
    if (!before.installed || !before.enabled) throw new CodexError('unauthorized');
  } else {
    const name = await command.prepare();
    const root = marketplaceRoot(home);
    await command.authorize();
    if (!command.verifyPrepared(name)) throw new CodexError('unauthorized');
    const added = await rpc.call('marketplace/add', { source: root });
    if (!catalogHomes(home).some(prefix => added.installedRoot === marketplaceRoot(prefix))) throw new CodexError('failed');
    const candidate = await inspectComputerUse(rpc, home, undefined, false);
    await command.authorize();
    if (candidate.name !== name || candidate.blocked || !command.verifyPrepared(name)) throw new CodexError('unauthorized');
    await rpc.call('plugin/install', { marketplacePath: marketplaceFile(home), pluginName: name }, 60_000);
  }
  await command.authorize();
  if (!command.verify()) throw new CodexError('unauthorized');
  await rpc.call('config/mcpServer/reload', {});
  const after = await inspectComputerUse(rpc, home, cwd, true, ownApps);
  if (!after.installed || !after.enabled) throw new CodexError('failed');
  return after;
}
