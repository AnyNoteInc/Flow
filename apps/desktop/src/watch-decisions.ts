import type { SessionStart } from './session-runs';
import { sameRevision, type WatchCard, type WatchHit, type WatchDecision } from '@flow/shared';
import type { Storage } from '@flow/db';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowDeployments } from './deployments';

export function watchDecisions(db: Storage, catalog: WorkflowCatalog, deploy: Pick<WorkflowDeployments, 'state' | 'enqueue'>,
  current: () => string | undefined, start: SessionStart,visible:(owner:string,hit:WatchHit)=>boolean=()=>true,
  fresh:(owner:string,hit:WatchHit)=>boolean=visible) {
  const { notices } = db;
  function valid(owner: string, card: WatchCard) {
    try {
      const { hit, launch } = card;
      const target = hit.action;
      if (!fresh(owner,hit) || !launch || target.kind !== 'run' || current() !== owner || db.publications.rights(target.id, target.version.revision) !== launch.rights)
        return false;
      const item = db.watches.get(owner, hit.watchId);
      const chosen = item.action;
      const version = catalog.get(target.id);
      return version.published?.graph.trigger.kind!=='message' && chosen.kind === 'run' && chosen.id === target.id && sameRevision(chosen.version, target.version) &&
        (item.status === 'triggered' ? item.revision === hit.revision + 1 :
          item.status === 'waiting' && item.repeat && item.revision === hit.revision && Date.parse(item.expiresAt) > Date.now()) &&
        !item.error && !version.conflict && version.applied?.status === 'active' &&
        sameRevision(version.published, target.version) && sameRevision(version.applied, target.version);
    } catch { return false; }
  }
  return (owner: string, input: WatchDecision) => {
    const card = notices.get(owner, input.id);
    if (current() !== owner || !visible(owner,card.hit)) throw new Error('Owner changed');
    const decision = notices.decide(owner, input, valid(owner, card));
    if (decision.status !== 'applying') return decision;
    const receipt = notices.confirmed(owner, input.id);
    const { hit, launch } = receipt;
    const target = hit.action;
    if (!launch || target.kind !== 'run') throw new Error('Missing approval');
    const run = db.runs.find(launch.runId);
    if (run) return notices.finish(owner, hit.id, run.workflowId === target.id && run.event.source === 'watch' &&
      run.event.key === launch.runId && sameRevision(run.version, target.version));
    if (!valid(owner, receipt)) return notices.finish(owner, hit.id, false);
    if (deploy.state(target.id) !== 'ready') return receipt;
    const source = catalog.get(target.id).published;
    if (!source) return notices.finish(owner, hit.id, false);
    // Only the immutable local identifiers are passed to the target. An
    // external reply can never select another workflow or become its prompt.
    start(launch.runId, () => current() === owner ? owner : undefined, active =>
      deploy.enqueue(target.id, target.version, {
        source: 'watch', key: launch.runId, title: 'Событие наблюдения', time: hit.at, project: source.graph.project,
      }, 0, { id: launch.runId, canStart: () => active() && valid(owner, receipt) }).run.id);
    return notices.finish(owner, hit.id, true);
  };
}
