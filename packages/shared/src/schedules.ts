import { z } from 'zod';
import { cronParts, editableWorkflowId, graphRevision, plainInstruction, workflowBlock, workflowTestTarget, workflowTrigger } from './workflows.ts';
import { runStatus } from './execution.ts';

export const scheduleTrigger = workflowTrigger.options[3].refine(trigger => cronParts(trigger.cron));
export const triggerInput = workflowTestTarget.extend({
  trigger: workflowTrigger.refine(trigger => trigger.kind !== 'schedule' || cronParts(trigger.cron)),
});
export const schedulePlan = z.strictObject({
  workflowId: editableWorkflowId, activation: z.uuid(), version: graphRevision, name: plainInstruction.max(100),
  trigger: scheduleTrigger, enabled: z.boolean(), control: z.int().positive(), nextAt: z.int().nonnegative().nullable(),
});
export const scheduleControl = schedulePlan.pick({ workflowId: true, activation: true, control: true, enabled: true });
export const scheduleDates = z.array(z.iso.datetime()).max(32);
export const scheduleView = schedulePlan.extend({
  available: z.boolean(), blocked: workflowBlock.optional(), next: scheduleDates,
  recent: z.array(z.strictObject({ id: z.uuid(), status: runStatus, time: z.iso.datetime() })).max(12),
});
export type SchedulePlan = z.infer<typeof schedulePlan>;
export type ScheduleView = z.infer<typeof scheduleView>;
export type ScheduleControl = z.infer<typeof scheduleControl>;
export type ScheduleTrigger = z.infer<typeof scheduleTrigger>;
