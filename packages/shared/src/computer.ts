import { z } from 'zod';

export const computerPluginName = z.enum(['computer-use', 'unified-computer-use']);
export type ComputerPluginName = z.infer<typeof computerPluginName>;

export const computerPlugin = z.strictObject({
  name: computerPluginName.optional(),
  version: z.string().max(128).optional(),
  installed: z.boolean(),
  enabled: z.boolean(),
  blocked: z.boolean(),
  mcpReady: z.boolean(),
  serverDisabled: z.literal(true).optional(),
});
export type ComputerPlugin = z.infer<typeof computerPlugin>;

export const desktopBundles = ['/Applications/ChatGPT.app', '/Applications/Codex.app'] as const;

// S7-13: computer use may never act on Flow itself. The core reads the bundle id of the running build from its
// Info.plist; when it cannot, both ids Flow may run under are denied, so the deny is never left out.
export const appBundleId = z.string().regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/).max(255);
export const flowBundleFallback = ['org.flow.desktop', 'com.github.Electron'] as const;
/**
 * The apps computer use is denied: the given valid ids and always both ids Flow may run under, so that a development
 * build cannot control an installed Flow, nor an installed Flow a development build.
 */
export function deniedApps(ids: readonly string[] | undefined): string[] {
  return [...new Set([...(ids ?? []).filter(id => appBundleId.safeParse(id).success), ...flowBundleFallback])];
}
/** Names of the computer-use servers of the bundled plugins (S6-18, S7-13). */
export function computerServer(server: { name: string; pluginId?: string | null }) {
  return server.name === 'computer-use' || server.name === 'cua_repl' || /(?:^|-)computer-use@/.test(server.pluginId ?? '');
}
