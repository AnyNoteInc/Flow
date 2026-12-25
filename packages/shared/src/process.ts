import { z } from 'zod';
import { graphStep, workflowKey } from './workflows.ts';
import { executionId, runId, stepKind } from './ipc.js';

export const replyOutcome = z.enum(['reply', 'timeout']);
export const replyPayload = z.strictObject({ runId, response: replyOutcome });
export type ReplyOutcome = z.infer<typeof replyOutcome>;

// The node can only ask for its own operation. Paths, roles, secrets and input are resolved by the core.
export const nodeRequest = z.strictObject({
  runId, executionId,
  nodeId: workflowKey.optional(),
  preview: z.literal(true).optional(), response: replyOutcome.optional(),
  kind: stepKind.exclude(['dispatch']),
  // Solo: the sidecar on 127.0.0.1; team: n8n by its internal host name. Each core still checks the exact origin.
  resumeUrl: z.string().max(200).regex(/^http:\/\/(?:127\.0\.0\.1|[a-z][a-z0-9-]{0,62}):[1-9]\d{0,4}\/webhook-waiting\/[1-9]\d{0,18}\?signature=[a-f0-9]{64}$/).optional(),
}).refine(value => graphStep.safeParse(value.kind).success === (value.nodeId !== undefined))
  .refine(value => !value.response || value.kind === 'compose')
  .refine(value => value.kind === 'wait' || value.kind === 'communicate' ? !!value.preview !== !!value.resumeUrl :
    !value.preview && (value.kind === 'approval' || value.kind === 'permission') === !!value.resumeUrl);
export const nodeResult = z.strictObject({
  runId, outcome: z.enum(['next', 'return', 'approved', 'rejected', 'skipped']),
  report: z.string().max(4096).optional(),
  diff: z.string().max(32768).optional(),
});
// The core limits every operation itself. During a long step its bridge keeps writing, so a node
// gives up only on a core that has gone silent, never on a step that merely takes long.
export const stepPulseMs = 25_000;
export const stepSilenceMs = 120_000;
export type NodeRequest = z.infer<typeof nodeRequest>;
export type NodeResult = z.infer<typeof nodeResult>;
