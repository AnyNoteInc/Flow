import type { SessionStart } from './session-runs';
import { personalSubject, sameRevision, type ObservationHit, type ObservationSubject, type WatchCard, type WatchHit, type WatchDecision } from '@flow/shared';
import type { Storage } from '@flow/db';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowDeployments } from './deployments';

const observed = (hit: WatchCard['hit']): hit is ObservationHit => 'version' in hit;

const neutral = 'Событие наблюдения';
/**
 * What a waiting run gets of a hit (S8-10). `closed`: the code of the repository stays on this computer, and so do its
 * names and commits. The summary is written into the run, where any chat may read it: words only the person may open stay out.
 */
export function shareable(hit: ObservationHit, subject: ObservationSubject | undefined, closed: boolean): ObservationHit {
  if (hit.expired || hit.trouble || !(closed || !subject || personalSubject(subject))) return hit;
  const { facts, link, ...rest } = hit;
  return closed || !subject ? { ...rest, title: neutral, shown: neutral, summary: 'Код этого репозитория не покидает компьютер, поэтому процесс знает только, что изменение было.' } :
    { ...rest, ...(facts && { facts }), ...(link && { link }), summary: 'Прочитанный текст в прогон не записан.' };
}

export function watchDecisions(db: Storage, catalog: WorkflowCatalog, deploy: Pick<WorkflowDeployments, 'state' | 'enqueue'>,
  current: () => string | undefined, start: SessionStart,visible:(owner:string,hit:WatchHit)=>boolean=()=>true,
  fresh:(owner:string,hit:WatchHit)=>boolean=visible) {
  const { notices } = db;
  function valid(owner: string, card: WatchCard) {
    try {
      const { hit, launch } = card;
      const target = hit.action;
      if (!launch || target.kind !== 'run' || !(observed(hit) || fresh(owner,hit)) || current() !== owner || db.publications.rights(target.id, target.version.revision) !== launch.rights)
        return false;
      // What a later reading of an observation could not do says nothing about the one that made this card.
      const item = observed(hit) ? { ...db.observations.get(owner, hit.watchId), error: null } : db.watches.get(owner, hit.watchId);
      const chosen = item.action;
      const version = catalog.get(target.id);
      return version.published?.graph.trigger.kind!=='message' && chosen.kind === 'run' && chosen.id === target.id && sameRevision(chosen.version, target.version) &&
        (item.status === 'triggered' ? item.revision === hit.revision + 1 :
          item.status === 'waiting' && item.repeat && item.revision === hit.revision && Date.parse(item.expiresAt) > Date.now()) &&
        !item.error && !version.conflict && version.applied?.status === 'active' &&
        sameRevision(version.published, target.version) && sameRevision(version.applied, target.version);
    } catch { return false; }
  }
  /** `closed`: the hit is of a repository whose code stays on this computer. */
  return (owner: string, input: WatchDecision, closed = false) => {
    const card = notices.get(owner, input.id);
    if (current() !== owner || !(observed(card.hit) || visible(owner,card.hit))) throw new Error('Owner changed');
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
    // The target gets the name the person gave the observation and the facts it compared. The text that was read stays
    // here: a stranger's words can never select another workflow or become its prompt.
    start(launch.runId, () => current() === owner ? owner : undefined, active =>
      deploy.enqueue(target.id, target.version, {
        source: 'watch', key: launch.runId, title: observed(hit) && !closed ? hit.title : neutral, time: hit.at, project: source.graph.project,
        ...(observed(hit) && !closed && hit.facts && { facts: hit.facts }),
      }, 0, { id: launch.runId, canStart: () => active() && valid(owner, receipt) }).run.id);
    return notices.finish(owner, hit.id, true);
  };
}
