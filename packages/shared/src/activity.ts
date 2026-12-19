import { z } from 'zod';
import { commChannel,digest, inputSource, projectName, timeZoneName, workflowKey } from './workflows.ts';
import { executionMode } from './execution.ts';

const counter = z.int().nonnegative();
const hour = z.int().min(0).max(23);
const actor = z.enum(['me', 'agents']);
const who = actor.or(z.literal('all'));
const group = z.enum(['process', 'repo', 'agent', 'channel']);
export const actionKind = z.enum([
  'manual', 'chat', 'settings', 'control', 'takeover', 'release', 'approve', 'reject', 'return', 'edit',
  'completed', 'failed', 'interrupted', 'cancelled', 'step', 'mr', 'draft', 'sent', 'tool', 'screen', 'wait', 'replyWait',
]);
export type ActionKind = z.infer<typeof actionKind>;
export const activityLabels: Record<ActionKind, string> = {
  manual: 'Ручной запуск', chat: 'Сообщение в чате', settings: 'Изменение настроек', control: 'Управление очередью',
  takeover: 'Перехват управления', release: 'Возврат управления', approve: 'Одобрено', reject: 'Отклонено',
  return: 'Возвращено на доработку', edit: 'Правка во «Входящих»', completed: 'Прогон завершён', failed: 'Ошибка прогона',
  interrupted: 'Прогон прерван', cancelled: 'Прогон отменён', step: 'Шаг процесса', mr: 'Создан MR',
  draft: 'Подготовлен черновик', sent: 'Отправлен ответ', tool: 'Вызов инструмента', screen: 'Работа с экраном',
  wait: 'Ожидание решения', replyWait:'Ожидание ответа',
};
const dimensions = {
  workflowId: workflowKey.optional(), repo: projectName.optional(),
  agent: z.enum(['developer', 'reviewer', 'tester', 'analyst', 'process', 'chat', 'assistant']).optional(),
  channel: inputSource.or(z.enum(['settings', 'inbox', 'desktop', 'mcp'])).optional(),
};
// A fixed metadata projection for recovery. Never include messages, snapshot
// bodies, comments, prompts, thread owners, file paths or approval proofs.
export const activityFact = z.strictObject({
  key: digest, audience:digest.optional(), at: counter.max(253_402_214_399_999), mode: executionMode,
  actor, kind: actionKind, duration: counter,
  runId: z.uuid().optional(), stepId: z.uuid().optional(), itemId: z.uuid().optional(), ...dimensions,
}).refine(row => !row.stepId || !!row.runId)
  .refine(row=>row.kind!=='sent' || !!row.audience && !!row.itemId && commChannel.safeParse(row.channel).success)
  .refine(row => (row.actor === 'me') ===
    ['manual','chat','settings','control','takeover','release','approve','reject','return','edit'].includes(row.kind))
  .refine(row => row.duration === 0 || (['wait', 'replyWait', 'screen'].includes(row.kind) && row.duration <= row.at));
export type ActivityFact = z.infer<typeof activityFact>;

export const activityQuery = z.strictObject({
  from: z.iso.date(), to: z.iso.date(), who, groupBy: group.optional(),
}).refine(value => value.from <= value.to && Date.parse(value.to) - Date.parse(value.from) <= 365 * 86_400_000);
const totals = z.strictObject({
  count: counter, completed: counter, failed: counter, interrupted: counter, cancelled: counter,
  approve: counter, reject: counter, return: counter, edit: counter, mr: counter, draft: counter, sent: counter,
  waitMs: counter, replyMs:counter, screenMs: counter, tokens: z.null(),
});
export type ActivityTotals = z.infer<typeof totals>;
export const activityReport = z.strictObject({
  timeZone: timeZoneName, first: z.iso.date().nullable(), recovered: counter,
  totals,
  entries: z.array(z.strictObject({ date: z.iso.date(), group: z.string().max(80), count: counter })),
  hours: z.array(z.strictObject({ date: z.iso.date(), hour, count: counter })),
  groups: z.array(z.strictObject({ group: z.string().max(80), totals })),
});
const pageKey = z.strictObject({ at: counter, key: digest });
export const dayQuery = z.strictObject({ date: z.iso.date(), hour: hour.optional(), who, before: pageKey.optional() });
export const dayReport = z.strictObject({
  items: z.array(pageKey.extend({
    actor, kind: actionKind, duration: counter, historical: z.boolean(), ...dimensions,
    runId: z.uuid().optional(), stepId: z.uuid().optional(), itemId: z.uuid().optional(),
    log: z.strictObject({ session: z.uuid(), seq: z.int().positive() }).optional(),
  })).max(80),
  next: pageKey.optional(),
});
export type ActivityQuery = z.infer<typeof activityQuery>;
export type DayQuery = z.infer<typeof dayQuery>;
export type DayReport = z.infer<typeof dayReport>;
