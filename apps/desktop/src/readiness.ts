import type { AuthStatus, ComputerPlugin, ComputerUseStatus } from '@flow/shared';

type Platform = ComputerUseStatus['platform'];
export interface Input {
  account: AuthStatus;
  platform: Platform;
  plugin?: ComputerPlugin;
  catalog: boolean;
  screenRecording: boolean;
  accessibility: boolean;
}

export function assessComputerUse(input: Input): ComputerUseStatus {
  const { account, platform, plugin, catalog, screenRecording, accessibility } = input;
  const platformSupported = platform === 'darwin' || platform === 'win32';
  const simulated = account.mode === 'replay';
  function reason(): ComputerUseStatus['reason'] {
    if (!account.online) return 'offline';
    if (account.mode === 'smoke') return 'smoke';
    // TODO(open-question-4) The internal provider needs a confirmed Responses endpoint.
    if (account.provider === 'internal') return 'provider';
    if (account.method === 'apiKey') return 'apiKey';
    if (!account.available || !account.method) return 'signedOut';
    if (!platformSupported) return 'unsupported';
    if (!plugin) return 'unknown';
    if (plugin.blocked) return 'blocked';
    if (!plugin.installed) return catalog ? 'missing' : 'catalog';
    if (!plugin.enabled) return 'disabled';
    if (plugin.serverDisabled) return 'serverDisabled';
    if (!plugin.mcpReady) return 'server';
    if (platform === 'darwin' && (!screenRecording || !accessibility)) return 'permissions';
    return 'ready';
  }
  const result = reason();
  return {
    platform, platformSupported, simulated, reason: result, screenRecording, accessibility,
    canInstall: result === 'server' || (catalog && (result === 'missing' || result === 'disabled')),
    pluginInstalled: !!plugin?.installed, pluginEnabled: !!plugin?.enabled, version: plugin?.version,
    mcpReady: !!plugin?.mcpReady && !plugin.serverDisabled,
  };
}
