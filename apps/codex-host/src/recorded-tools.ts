import { isDeepStrictEqual } from 'node:util';
import { callGateway, records } from '@flow/mcp';
import {
  graphRevision, watchRef, workflowChatLink, workflowTestReport, workflowTestTarget, type McpCall,
  type ToolLease, type WorkflowChatLink, type WorkflowTestTarget,
} from '@flow/shared';

export type RecordedTurn = { links: WorkflowChatLink[]; proposal?: boolean; observation?: boolean; started?: boolean; target?: WorkflowTestTarget };

// Bind only declared slots in a verified recording to receipts from the same
// thread. User text and model output are never evaluated as instructions here.
export async function playTools(lease: ToolLease, turn: RecordedTurn, calls: McpCall[], signal: AbortSignal,
  active: () => boolean) {
  let watch: { id: string; revision: number } | undefined;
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
    if (call.name==='watch_get' && args.id==='$watch') {
      if (!watch) throw new Error('No watch selected');
      args.id=watch.id;
    }
    if (call.name==='watch_update' && args.id==='$watch') {
      if (!watch || !args.patch || typeof args.patch!=='object' || !('revision' in args.patch) ||
          args.patch.revision!=='$revision') throw new Error('Missing watch revision');
      args.id=watch.id;
      args.patch={...args.patch,revision:watch.revision};
    }
    if (call.name === 'watch_cancel' && args.id === '$watch' && args.revision === '$revision') {
      if (!watch) throw new Error('Ambiguous observation');
      Object.assign(args, watch);
    }
    if (call.name.startsWith('ext_')) {
      const catalog = await callGateway(lease, undefined, signal);
      if (!active() || !Array.isArray(catalog.tools) || !catalog.tools.some(row => row?.name === call.name))
        throw new Error('Tool unavailable');
    }
    const result = await callGateway(lease, { name: call.name, arguments: args }, signal);
    signal.throwIfAborted();
    if (!active()) throw new Error('Expired tool context');
    if (call.name.startsWith('ext_')) {
      const expected = call.name === 'ext_docs__search' && args.query === records.billing.id ? { items: [records.billing] } :
        call.name === 'ext_docs__add_comment' && args.target === records.billing.id ? { target: records.billing.id, simulated: true } : null;
      if (!expected || !isDeepStrictEqual(expected, result)) throw new Error('Unexpected training response');
      continue;
    }
    if (result.cardId && call.name.startsWith('watch_')) {
      turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
      turn.observation = true;
      return;
    }
    if (call.name === 'watch_list') {
      const items = Array.isArray(result.items) ? result.items : [];
      const matches = items.filter(item => item.creator === 'agent' && item.status === 'waiting');
      if (matches.length === 1 && result.count === items.length)
        watch = watchRef.parse({ id: matches[0].id, revision: matches[0].revision });
    } else if (call.name==='watch_get') {
      if (!watch || result.id!==watch.id || result.revision!==watch.revision) throw new Error('Changed watch');
    } else if (['watch_create','watch_update','watch_cancel'].includes(call.name)) {
      if (result.error) throw new Error('Observation unavailable');
      turn.links.push(workflowChatLink.parse({ kind: 'watch', watchId: result.id }));
    } else if (result.cardId) {
      turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
      if (call.name === 'workflow_run') return;
      if (!['workflow_publish', 'workflow_archive', 'workflow_unpublish'].includes(call.name)) {
        turn.proposal = true;
        return;
      }
    } else if (['workflow_create', 'workflow_update', 'workflow_restore', 'workflow_triggers'].includes(call.name)) {
      const version = graphRevision.parse({ revision: result.revision, digest: result.digest });
      const target = workflowTestTarget.parse({ id: result.id, version });
      if (target.id !== (call.name === 'workflow_create' ? (args.graph as { id: string }).id : args.id)) {
        throw new Error('Unrelated workflow receipt');
      }
      turn.target = target;
      const prior = turn.links.findIndex(item => item.kind === 'draft' && item.id === target.id);
      if (prior === -1) turn.links.push({ kind: 'draft', ...target });
      else turn.links[prior] = { kind: 'draft', ...target };
    } else if (call.name === 'workflow_run') {
      turn.links.push(workflowChatLink.parse({ kind: 'run', ...turn.target, runId: result.runId }));
      turn.started = true;
    } else if (call.name === 'workflow_test') {
      const { id, version, testId } = workflowTestReport.parse(result.report);
      turn.links.push({ kind: 'test', id, version, testId });
    }
  }
}
