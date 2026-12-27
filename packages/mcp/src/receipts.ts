import { graphRevision, workflowChatLink, workflowTestReport, workflowTestTarget, type WorkflowChatLink, type WorkflowTestTarget } from '@flow/shared';

/** What the calls of one turn left behind: links for the answer and the draft it worked on. */
export interface ToolTurn { links: WorkflowChatLink[]; proposal?: boolean; observation?: boolean; started?: boolean; target?: WorkflowTestTarget }

/** Records a completed call. True when the turn now waits for a person or a run. */
export function noteReceipt(turn: ToolTurn, name: string, args: Record<string, unknown>, result: Record<string, unknown>): boolean {
  // S7-08: the browser waits for the person: a card to decide, or a sign-in to do.
  if (name.startsWith('browser_')) {
    if (result.cardId) {
      turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
      return true;
    }
    return result.waiting === 'signin';
  }
  // S8-06: only the core writes `cardId`; the answer of a server is a text inside its result.
  if (name === 'confirm_action' || name.startsWith('ext_')) {
    if (result.cardId) turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
    return !!result.cardId;
  }
  // S8-10: the core explained why there is no card, and the agent goes on with that.
  if (name.startsWith('watch_') && typeof result.refused === 'string') return false;
  if (result.cardId && name.startsWith('watch_')) {
    turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
    turn.observation = true;
    return true;
  }
  if (['watch_create', 'watch_update', 'watch_cancel'].includes(name)) {
    if (result.error) throw new Error('Observation unavailable');
    turn.links.push(workflowChatLink.parse({ kind: 'watch', watchId: result.id }));
  } else if (result.cardId) {
    turn.links.push(workflowChatLink.parse({ kind: 'decision', cardId: result.cardId }));
    if (name === 'workflow_run') return true;
    if (!['workflow_publish', 'workflow_archive', 'workflow_unpublish'].includes(name)) {
      turn.proposal = true;
      return true;
    }
  } else if (['workflow_create', 'workflow_update', 'workflow_restore', 'workflow_triggers'].includes(name)) {
    const version = graphRevision.parse({ revision: result.revision, digest: result.digest });
    const target = workflowTestTarget.parse({ id: result.id, version });
    if (target.id !== (name === 'workflow_create' ? (args.graph as { id: string }).id : args.id)) throw new Error('Unrelated workflow receipt');
    turn.target = target;
    const prior = turn.links.findIndex(item => item.kind === 'draft' && item.id === target.id);
    if (prior === -1) turn.links.push({ kind: 'draft', ...target });
    else turn.links[prior] = { kind: 'draft', ...target };
  } else if (name === 'workflow_run') {
    turn.links.push(workflowChatLink.parse({ kind: 'run', id: args.id, version: args.version, runId: result.runId }));
    turn.started = true;
  } else if (name === 'workflow_test') {
    const { id, version, testId } = workflowTestReport.parse(result.report);
    turn.links.push({ kind: 'test', id, version, testId });
  }
  return false;
}
