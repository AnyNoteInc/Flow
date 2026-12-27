import { z } from 'zod';
import { digest, graphStep, workflowKey } from './workflows.ts';
import { executionId, runId, stepKind } from './ipc.js';

export const replyOutcome = z.enum(['reply', 'timeout']);
export const replyPayload = z.strictObject({ runId, response: replyOutcome });
export type ReplyOutcome = z.infer<typeof replyOutcome>;

// The node can only ask for its own operation. Paths, roles, secrets and input are resolved by the core.
/** The steps that may follow a wait (S8-10): each of them says how the wait ended, and the core compares. */
export const afterWait = ['agent', 'browser', 'compose'] as const;
export const nodeRequest = z.strictObject({
  runId, executionId,
  nodeId: workflowKey.optional(),
  preview: z.literal(true).optional(), response: replyOutcome.optional(),
  kind: stepKind.exclude(['dispatch', 'communicate']),
  // Solo: the sidecar on 127.0.0.1; team: n8n by its internal host name. Each core still checks the exact origin.
  resumeUrl: z.string().max(200).regex(/^http:\/\/(?:127\.0\.0\.1|[a-z][a-z0-9-]{0,62}):[1-9]\d{0,4}\/webhook-waiting\/[1-9]\d{0,18}\?signature=[a-f0-9]{64}$/).optional(),
}).refine(value => graphStep.safeParse(value.kind).success === (value.nodeId !== undefined))
  .refine(value => !value.response || (afterWait as readonly string[]).includes(value.kind))
  // An agent step parks only when a call it asked for waits for the person (S8-06).
  .refine(value => value.kind === 'agent' ? !value.preview : value.kind === 'wait' || value.kind === 'browser' ? !!value.preview !== !!value.resumeUrl :
    !value.preview && (value.kind === 'approval' || value.kind === 'permission') === !!value.resumeUrl);
export const nodeResult = z.strictObject({
  // `waiting`: the step is not over, the node parks its execution until the core resumes it.
  runId, outcome: z.enum(['next', 'return', 'approved', 'rejected', 'skipped', 'waiting']),
  report: z.string().max(4096).optional(),
  diff: z.string().max(32768).optional(),
});
// The core limits every operation itself. During a long step its bridge keeps writing, so a node
// gives up only on a core that has gone silent, never on a step that merely takes long.
export const stepPulseMs = 25_000;
export const stepSilenceMs = 120_000;
export type NodeRequest = z.infer<typeof nodeRequest>;
export type NodeResult = z.infer<typeof nodeResult>;

// S7-09: a browser step of a process run in runtime.db. The run's n8n execution waits on it; the address that resumes
// the execution is kept sealed by the core (`resumeCipher`), so that the run goes on after a restart of the application.
/** sent: the person approved the step's form and it went; after a restart the step only resumes, it does not redo the task. */
export const browserStepPhase = z.enum(['open', 'site', 'signin', 'working', 'submit', 'sending', 'sent', 'done']);
export type BrowserStepPhase = z.infer<typeof browserStepPhase>;
export const browserStepRecord = z.strictObject({
  stepId: runId, runId, nodeId: workflowKey, executionId, workflow: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), graphDigest: digest,
  resumeCipher: z.instanceof(Uint8Array), phase: browserStepPhase, attempts: z.int().min(1).max(100),
});
export type BrowserStepRecord = z.infer<typeof browserStepRecord>;
