import { z } from 'zod';
import { appliedVersion, connectSteps, digest, editableWorkflowId, graphNode, graphRevision, plainInstruction, saveDraftInput, workflowDocument,
  workflowKey, workflowTestTarget, type WorkflowDocument } from './workflows.ts';
import { internalTool, toolDescription, toolRole, type InternalTool } from './tools.ts';

const id = editableWorkflowId;
const ref = z.strictObject({ id });
const revision = z.int().positive();
const node = workflowKey;
export const patchAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('rename'), name: plainInstruction.max(100) }),
  z.strictObject({ op: z.literal('instruction'), node, prompt: plainInstruction }),
  z.strictObject({ op: z.literal('add'), after: node, step: graphNode }),
  z.strictObject({ op: z.literal('replace'), step: graphNode }),
  z.strictObject({ op: z.literal('remove'), node }),
  z.strictObject({ op: z.literal('move'), node, after: node }),
]);
export const graphPatch = z.strictObject({ id, expected: graphRevision, changes: z.array(patchAction).min(1).max(32) });
export type GraphPatch = z.infer<typeof graphPatch>;

export function patchGraph(value: WorkflowDocument, patch: GraphPatch) {
  const graph = workflowDocument.parse(value);
  const input = graphPatch.parse(patch);
  if (input.id !== graph.id) throw new Error('Unrelated workflow');
  function find(id: string) {
    const index = graph.nodes.findIndex(item => item.id === id);
    if (index < 0) throw new Error('Unknown node');
    return index;
  }
  for (const edit of input.changes) {
    switch (edit.op) {
      case 'rename': graph.name = edit.name; break;
      case 'instruction': {
        const step = graph.nodes[find(edit.node)];
        if (step?.type !== 'agent') throw new Error('Not an agent');
        step.parameters.prompt = edit.prompt;
        break;
      }
      case 'add':
        if (graph.nodes.some(item => item.id === edit.step.id)) throw new Error('Duplicate node');
        graph.nodes.splice(find(edit.after) + 1, 0, edit.step);
        break;
      case 'remove': graph.nodes.splice(find(edit.node), 1); break;
      case 'replace': graph.nodes[find(edit.step.id)] = edit.step; break;
      case 'move': {
        const positions = graph.nodes.map(step => step.position);
        const [step] = graph.nodes.splice(find(edit.node), 1);
        graph.nodes.splice(find(edit.after) + 1, 0, step!);
        graph.nodes.forEach((item, index) => { item.position = positions[index]!; });
      }
    }
  }
  return workflowDocument.parse({ ...graph, connections: connectSteps(graph.nodes) });
}

export const workflowToolInputs = {
  workflow_list: z.strictObject({}),
  workflow_get: ref.extend({ revision: revision.optional() }),
  workflow_history: ref,
  workflow_diff: ref.extend({ from: revision, to: revision }),
  node_search: z.strictObject({ query: plainInstruction.max(80) }),
  node_describe: z.strictObject({ id: workflowKey }),
  workflow_create: z.strictObject({ graph: workflowDocument }),
  workflow_update: graphPatch,
  workflow_validate: z.strictObject({ graph: workflowDocument }),
  workflow_restore: ref.extend({ revision, expected: graphRevision.nullable() }),
  workflow_test: workflowTestTarget,
  workflow_publish: workflowTestTarget, workflow_unpublish: workflowTestTarget, workflow_archive: workflowTestTarget,
};
export type WorkflowTool = keyof typeof workflowToolInputs;
export function describeTool(name: InternalTool, description: string, input: z.ZodType) {
  const raw = z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' });
  return toolDescription.parse({ name, description, inputSchema: raw });
}

export const commandAction = z.discriminatedUnion('kind', [
  saveDraftInput.extend({ kind: z.literal('draft') }),
]);
export const commandContent = z.strictObject({
  action: commandAction, requester: z.uuid(), role: toolRole, tool: internalTool, workflowId: id,
  current: appliedVersion.nullable(), rights: digest, changes: z.array(z.string().max(240)).max(100),
});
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
