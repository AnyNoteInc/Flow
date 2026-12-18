import { z } from 'zod';
import { graphStep, workflowKey } from './workflows.ts';
import { executionId, runId, stepKind } from './ipc.js';

// The node can only ask for its own operation. Paths, roles, secrets and input are resolved by the core.
export const nodeRequest = z.strictObject({
  runId, executionId,
  nodeId: workflowKey.optional(),
  kind: stepKind.exclude(['dispatch']),
  resumeUrl: z.string().max(160).regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/webhook-waiting\/[1-9]\d{0,18}\?signature=[a-f0-9]{64}$/).optional(),
}).refine(value => graphStep.safeParse(value.kind).success === (value.nodeId !== undefined))
  .refine(value => (value.kind === 'approval' || value.kind === 'permission') === (value.resumeUrl !== undefined));
export const nodeResult = z.strictObject({
  runId, outcome: z.enum(['next', 'return', 'approved', 'rejected', 'skipped']),
  report: z.string().max(4096).optional(),
  diff: z.string().max(32768).optional(),
});
export type NodeRequest = z.infer<typeof nodeRequest>;
export type NodeResult = z.infer<typeof nodeResult>;
