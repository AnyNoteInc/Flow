import { callGateway } from '@flow/mcp';
import {
  graphRevision, workflowChatLink, workflowTestReport, workflowTestTarget, type McpCall,
  type ToolLease, type WorkflowChatLink, type WorkflowTestTarget,
} from '@flow/shared';

export type RecordedTurn = { links: WorkflowChatLink[]; proposal?: boolean; started?: boolean; target?: WorkflowTestTarget };

// Bind only declared slots in a verified recording to receipts from the same
// thread. User text and model output are never evaluated as instructions here.
export async function playTools(lease: ToolLease, turn: RecordedTurn, calls: McpCall[], signal: AbortSignal,
  active: () => boolean) {
  for (const call of calls) {
    if (!active()) throw new Error('Expired tool context');
    signal.throwIfAborted();
    const args = { ...call.arguments };
    if (call.name === 'workflow_create' && args.graph && typeof args.graph === 'object' && 'id' in args.graph &&
        args.graph.id === '$new') {
      const id = 'chat-' + lease.threadId.replaceAll('-', '');
      if (turn.target?.id === id) {
        turn.links.push({ kind: 'draft', ...turn.target });
        continue;
      }
      args.graph = { ...args.graph, id };
    }
    if (args.id === '$workflow') {
      if (!turn.target) throw new Error('Missing workflow context');
      args.id = turn.target.id;
      for (const key of ['expected', 'version']) if (args[key] === '$version') args[key] = turn.target.version;
    }
    const result = await callGateway(lease, { name: call.name, arguments: args }, signal);
    signal.throwIfAborted();
    if (!active()) throw new Error('Expired tool context');
    if (result.cardId) {
      turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
      if (call.name === 'workflow_run') return;
      if (!['workflow_publish', 'workflow_archive', 'workflow_unpublish'].includes(call.name)) {
        turn.proposal = true;
        return;
      }
    } else if (['workflow_create', 'workflow_update', 'workflow_restore'].includes(call.name)) {
      const version = graphRevision.parse({ revision: result.revision, digest: result.digest });
      turn.target = workflowTestTarget.parse({ id: result.id, version });
      turn.links.push({ kind: 'draft', ...turn.target });
    } else if (call.name === 'workflow_run') {
      turn.links.push(workflowChatLink.parse({ kind: 'run', ...turn.target, runId: result.runId }));
      turn.started = true;
    } else if (call.name === 'workflow_test') {
      const { id, version, testId } = workflowTestReport.parse(result.report);
      turn.links.push({ kind: 'test', id, version, testId });
    }
  }
}
