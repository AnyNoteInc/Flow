import { z } from 'zod';
import { appliedVersion, digest, editableWorkflowId, graphNode, graphRevision, plainInstruction, saveDraftInput, stepInstruction,
  savedWorkflow, workflowDocument, workflowKey, workflowTestTarget, type WorkflowDocument } from './workflows.ts';
import { insertStep, moveStep, removeStep, replaceStep } from './graph-edit.ts';
import { triggerInput } from './schedules.ts';
import { routeAction } from './routing.ts';
import { incomingEvent, runPriority, runStatus } from './execution.ts';
import { internalTool, toolDescription, toolRole, type InternalTool } from './tools.ts';

const id = editableWorkflowId;
const ref = z.strictObject({ id });
const revision = z.int().positive();
const node = workflowKey;
export const patchAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('rename'), name: plainInstruction.max(100) }),
  z.strictObject({ op: z.literal('instruction'), node, prompt: stepInstruction }),
  z.strictObject({ op: z.literal('add'), after: node, step: graphNode }),
  z.strictObject({ op: z.literal('replace'), step: graphNode }),
  z.strictObject({ op: z.literal('remove'), node }),
  z.strictObject({ op: z.literal('move'), node, after: node }),
]);
export const graphPatch = z.strictObject({ id, expected: graphRevision, changes: z.array(patchAction).min(1).max(32) });
export type GraphPatch = z.infer<typeof graphPatch>;

export function patchGraph(value: WorkflowDocument, patch: GraphPatch) {
  let graph = workflowDocument.parse(value);
  const input = graphPatch.parse(patch);
  if (input.id !== graph.id) throw new Error('Unrelated workflow');
  function find(id: string) {
    const step = graph.nodes.find(item => item.id === id);
    if (!step) throw new Error('Unknown node');
    return step;
  }
  for (const edit of input.changes) {
    switch (edit.op) {
      case 'rename': graph = { ...graph, name: edit.name }; break;
      case 'instruction': {
        const step = find(edit.node);
        if (step.type !== 'agent') throw new Error('Not an agent');
        graph = replaceStep(graph, { ...step, parameters: { ...step.parameters, prompt: edit.prompt } });
        break;
      }
      case 'add':
        if (graph.nodes.some(item => item.id === edit.step.id)) throw new Error('Duplicate node');
        graph = insertStep(graph, edit.step, find(edit.after).id);
        break;
      case 'remove': graph = removeStep(graph, find(edit.node).id); break;
      case 'replace': find(edit.step.id); graph = replaceStep(graph, edit.step); break;
      case 'move': graph = moveStep(graph, find(edit.node).id, find(edit.after).id);
    }
  }
  return workflowDocument.parse(graph);
}

export const workflowToolInputs = {
  workflow_list: z.strictObject({}),
  workflow_get: ref.extend({ revision: revision.optional() }),
  workflow_history: ref,
  workflow_diff: ref.extend({ from: revision, to: revision }),
  node_search: z.strictObject({ query: plainInstruction.max(80) }),
  node_describe: z.strictObject({ id: workflowKey }),
  workflow_create: z.strictObject({ graph: savedWorkflow }),
  workflow_update: graphPatch,
  workflow_validate: z.strictObject({ graph: savedWorkflow }),
  workflow_restore: ref.extend({ revision, expected: graphRevision.nullable() }),
  workflow_test: workflowTestTarget, workflow_triggers: triggerInput,
  workflow_publish: workflowTestTarget, workflow_unpublish: workflowTestTarget, workflow_archive: workflowTestTarget,
};
export type WorkflowTool = keyof typeof workflowToolInputs;
export function describeTool(name: InternalTool, description: string, input: z.ZodType) {
  const raw = z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' });
  return toolDescription.parse({ name, description, inputSchema: raw });
}

const runRef = z.strictObject({ id: z.uuid() });
export const executionInputs = {
  execution_list: z.strictObject({ workflowId: workflowKey.optional(), limit: z.int().min(1).max(50).optional(),
    status: runStatus.optional() }),
  execution_get: runRef,
  execution_logs: runRef.extend({ limit: z.int().min(1).max(50).optional() }),
  workflow_run: workflowTestTarget.extend({ input: z.strictObject({ title: plainInstruction.max(200) }).optional(), priority: runPriority.optional() }),
  execution_stop: runRef,
  execution_retry: runRef,
};
export type ExecutionTool = keyof typeof executionInputs;
export const executionAction = z.strictObject({
  kind: z.literal('execution'), operation: z.enum(['start', 'stop', 'retry']),
  runId: z.uuid(), priorId: z.uuid().optional(), priorStatus: runStatus.optional(),
  priority: runPriority, version: graphRevision.nullable(), event: incomingEvent,
}).refine(action =>
  action.operation === 'start' ? !action.priorId && !action.priorStatus && action.version && action.event.source === 'manual' :
    action.operation === 'stop' ? !action.priorId && ['running', 'waiting', 'queued'].includes(action.priorStatus ?? '') :
      !!action.priorId && action.runId !== action.priorId && ['failed', 'interrupted'].includes(action.priorStatus ?? ''));
export type ExecutionAction = z.infer<typeof executionAction>;

export const commandAction = z.discriminatedUnion('kind', [
  executionAction, routeAction,
  saveDraftInput.omit({ autosave: true }).extend({ kind: z.literal('draft'), bindings: digest.optional() }),
]);
export const commandContent = z.strictObject({
  action: commandAction, requester: z.uuid(), role: toolRole.or(z.literal('rule')), tool: internalTool, workflowId: workflowKey,
  current: appliedVersion.nullable(), rights: digest, changes: z.array(z.string().max(240)).max(100),
  /** The session of the chat that asked: it hears the decision (S8-06). */
  conversation: z.uuid().optional(),
}).refine(value => (value.role === 'rule') === (value.action.kind === 'route') &&
  (value.action.kind !== 'route' || (value.tool === 'workflow_run' && value.action.rule.workflowId === value.workflowId &&
    value.requester === value.action.eventId && value.action.rule.inbox === 'ask')));
export const commandSnapshot = z.strictObject({
  id: z.uuid(), version: z.int().positive(), createdAt: z.iso.datetime(),
  status: z.enum(['pending', 'applying', 'approved', 'rejected', 'expired']), command: commandContent,
});
export const commandCard = commandSnapshot.extend({ digest });
export const commandDecision = commandCard.pick({ id: true, version: true, digest: true }).extend({ decision: z.enum(['approve', 'reject']) });
export type CommandAction = z.infer<typeof commandAction>;
export type CommandContent = z.infer<typeof commandContent>;
export type CommandCard = z.infer<typeof commandCard>;
export type CommandDecision = z.infer<typeof commandDecision>;
