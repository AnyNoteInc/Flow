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
