import { z } from 'zod';

export const agentRoles = ['analyst', 'developer', 'reviewer'] as const;
export type AgentRole = typeof agentRoles[number];
export const rolePreset = z.strictObject({
  model: z.enum(['default', 'fast', 'detailed']),
  effort: z.enum(['low', 'medium', 'high']),
  instruction: z.enum(['standard', 'brief', 'evidence']),
});
export const instructionPresets = {
  standard: '',
  brief: 'Ответь кратко. Сначала укажи результат, затем следующий шаг.',
  evidence: 'Отдели факты от гипотез. Для каждого вывода явно укажи основание.',
} as const;
export type RolePreset = z.infer<typeof rolePreset>;
export const presets = z.strictObject({ analyst: rolePreset, developer: rolePreset, reviewer: rolePreset });
export type Presets = z.infer<typeof presets>;
const standard: RolePreset = { model: 'default', effort: 'medium', instruction: 'standard' };
export const defaultPresets: Presets = { analyst: { ...standard }, developer: { ...standard }, reviewer: { ...standard } };

export const shortcutKeys = ['K', 'I', 'J'] as const;
export const shortcuts = z.strictObject({ jump: z.enum(shortcutKeys), inbox: z.enum(shortcutKeys) })
  .refine(value => value.jump !== value.inbox);
export const shortcutDefaults = { jump: 'K', inbox: 'I' } as const;
export const fileArea = z.enum(['agents', 'skills', 'packages', 'mcp', 'workflows', 'exports']);
export const systemPreview = z.enum(['notification', 'startup', 'close']);
export const previewResult = z.enum(['notify', 'start', 'tray', 'quit', 'none']);
export const noticeKind = z.enum(['inbox', 'watch', 'example']);
/**
 * What the system did with «Запуск при входе» (S6-04): on, waiting for the user's approval in the
 * login items, off, refused, or not available in this build (development, test profile).
 */
export const loginItemState = z.enum(['enabled', 'approval', 'off', 'failed', 'unavailable']);
export const systemSettings = z.strictObject({
  simulated: z.boolean(), notifications: z.boolean(), launchAtLogin: z.boolean(), tray: z.boolean(), loginItem: loginItemState,
  codex: z.string().max(60), n8n: z.string().max(60), node: z.string().max(60),
});
export type FileArea = z.infer<typeof fileArea>;
export type SystemPreview = z.infer<typeof systemPreview>;
export type PreviewResult = z.infer<typeof previewResult>;
export type SystemSettings = z.infer<typeof systemSettings>;
export type NoticeKind = z.infer<typeof noticeKind>;
export type LoginItemState = z.infer<typeof loginItemState>;
