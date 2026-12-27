import type { RunQueue } from '@flow/engine';
import { replyWaits, type ReplyWaits } from './reply-wait';
import type { Decision } from './computer-access';
import type { SessionStart } from './session-runs';
import { shareable, watchDecisions } from './watch-decisions';
import { eventTools } from './watch-tools';
import { observationTools, type ObservationToolsOptions } from './observation-tools';
import { observationService, type ObservationServiceOptions } from './observation-service';
import type { WorkflowDeployments } from './deployments';
import type { WorkflowCatalog } from './workflow-catalog';
import { powerMonitor } from 'electron';
import { createWatcher } from '@flow/watch';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { commChannel, eventOperation, observedOperation, sameRevision, sourceKind, standardLimits, type ObservationCheck, type ObservationHit, type ObservationSubject, type WatchCheck, type WatchVerdict } from '@flow/shared';
import type { EventChannel, FlowEvents, WatchInput } from '@flow/shared';
import type { Handlers } from './gateway';

export interface WatchAccount {
  owner: (generation?: number) => string | undefined;
  checkWatch: (owner: string, input: WatchCheck | ObservationCheck, signal: AbortSignal) => Promise<WatchVerdict>;
  /** The chat of the person: what they typed there, and how it hears about its cards. */
  wrote: ObservationToolsOptions['wrote'];
  decided: (conversation: string, decision: Decision) => unknown;
}
/** What observations of anything need besides the store, the account and the queue (S8-10). */
export interface Observing extends Pick<ObservationServiceOptions, 'home' | 'reader' | 'looks' | 'window' | 'dialog' | 'program' | 'choices'>, Pick<ObservationToolsOptions, 'readable'> {
  /** The application is closing: no more questions to Codex. */
  closing: () => boolean;
  /** Tells the person who is in another program, by the title they gave the observation. */
  attention: (hit: { id: string; title: string }) => void;
}
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

// The recorded objects of the test profile. Outside it nothing delivers such events any more, and a person follows a link,
// a file or a tool instead (S8-04, S8-10).
function recorded(item: WatchInput) {
  if (item.project !== 'billing') return false;
  switch (item.source) {
    case 'jira': return item.target === (item.condition.event === 'jql.added' ? 'billing-open' : 'PAY-241');
    case 'gitlab': return item.target === 'mr-17';
    case 'sentry': return item.target === '241';
  }
}

export function watchService(db: Storage, account: WatchAccount, publish: Publish, logs: SessionLogger, redactor: Redactor,
  catalog: WorkflowCatalog, deploy: WorkflowDeployments, start: SessionStart, queue: RunQueue, observing: Observing) {
  const live = db.runs.mode !== 'replay';
  const available = (item: WatchInput) => !live && recorded(item);
  const removed = (item: WatchInput) => live || commChannel.safeParse(item.source).success;
  // Before anything is scheduled: what followed the former connections would wait in vain.
  let retired: ReturnType<typeof db.observations.retire> = [];
  try { if (live) retired = db.observations.retire(Date.now()); } catch { logs.log('error', 'watch.retire.failed', 'Не удалось закрыть старые наблюдения'); }
  function user(generation: number) {
    const owner = account.owner(generation);
    if (!owner) throw new Error('Session changed');
    return owner;
  }
  let replies: ReplyWaits | undefined = undefined;
  function permitted(_owner: string, item: WatchInput) {
    const tracker = sourceKind.safeParse(item.source);
    return tracker.success && !!available(item) && db.access.enabled(tracker.data);
  }
  const engine = createWatcher({
    store: db.watches, limits: () => db.getSettings('watches').watchLimits ?? standardLimits,
    current: account.owner, permitted,
    check: account.checkWatch, sensitive: text => redactor.containsSecret(text),
    failed: () => logs.log('error', 'watch.failed', 'Не удалось проверить наблюдения'),
    notify(owner, hit) {
      if (owner && hit) replies?.received(owner, hit);
      if (owner && owner !== account.owner()) return;
      if (owner && hit) publish('watch.hit', { watchId: hit.watchId, expired: hit.expired });
      publish('watches.changed', {});
    },
  });
  /** Only a published process that can start may follow a hit. */
  const runnable: ObservationServiceOptions['runnable'] = ({ id, version }) => {
    try {
      const { published, applied, conflict } = catalog.get(id);
      return !conflict && !!published && !catalog.removed(published.graph) && applied?.status === 'active' &&
        sameRevision(published, version) && sameRevision(applied, version);
    } catch { return false; }
  };
  const observations = observationService({ db, ...observing, owner: account.owner, ask: account.checkWatch, runnable, redactor, logs,
    slot: () => observing.closing() ? undefined : queue.reserveMaintenance(),
    changed: () => publish('watches.changed', {}),
    hit(owner, hit) {
      if (hit.creator === 'process') return void pass(owner, hit);
      if (owner !== account.owner()) return;
      publish('watch.hit', { watchId: hit.watchId, expired: hit.expired });
      observing.attention(hit);
    } });
  const { observer } = observations;
  /** Whether nothing of what the hit says may leave this computer. Asked when it is used: the person may have changed it since. */
  async function closed(owner: string, { kind, watchId }: Pick<ObservationHit, 'kind' | 'watchId'>) {
    if (kind !== 'repository') return false;
    try {
      const { subject } = db.observations.get(owner, watchId);
      return subject.kind !== 'repository' || await observing.reader.perimeter(subject);
    } catch { return true; }
  }
  async function pass(owner: string, hit: ObservationHit) {
    let subject: ObservationSubject | undefined;
    try { ({ subject } = db.observations.get(owner, hit.watchId)); } catch { /* Then nothing of it is told. */ }
    waits.observed(owner, shareable(hit, subject, await closed(owner, hit)));
  }
  const waits = replyWaits(db.runs, queue, engine, account.owner,
    () => logs.log('error', 'watch.cancel.failed', 'Не удалось завершить ожидание ответа'), observations.waits);
  replies = waits;
  powerMonitor.on('suspend', engine.suspend);
  powerMonitor.on('resume', engine.resume);

  function linked(id: string, input: WatchInput) {
    const { event } = db.runs.get(id);
    if (event.source !== 'sentry' || event.project !== input.project ||
        !((input.source === 'jira' && event.issue?.shortId === input.target) ||
          (input.source === 'sentry' && event.issue?.externalId === input.target))) throw new Error('Unrelated run');
  }

  const decide = watchDecisions(db, catalog, deploy, account.owner, start);
  const changed = () => publish('watches.changed', {});
  const events = eventTools(engine, account.owner, db, changed);
  const chat = observationTools({ db, observer, current: account.owner, wrote: account.wrote, readable: observing.readable, runnable, perimeter: observing.reader.perimeter,
    decided: (conversation, decision) => { account.decided(conversation, decision); }, changed });
  const handlers: Handlers = {
    // Requests about a removed channel or a company system cannot be approved any more, so they are not shown (S8-03, S8-04).
    'inbox.watchRequests': ({ generation }) => db.watchRequests.list(user(generation)).filter(({ proposal: { operation } }) =>
      !eventOperation(operation) || !removed(operation.op === 'create' ? operation.input : operation.previous)),
    'inbox.decideWatchRequest': ({ generation, input }) => {
      const owner = user(generation);
      if (observedOperation(db.watchRequests.get(owner, input.id).proposal.operation)) {
        let reason: ReturnType<typeof chat.apply>;
        const result = db.watchRequests.decide(owner, input, (proposal, id) => !(reason = chat.apply(owner, proposal, id)));
        changed();
        chat.tell(result.proposal, result.id, result.status as Exclude<typeof result.status, 'pending'>, reason);
        return result;
      }
      const result = db.watchRequests.decide(owner, input, (proposal, id) => events.apply(owner, proposal, id));
      changed();
      return result;
    },
    'inbox.watches': ({ generation }) => db.notices.list(user(generation)),
    'inbox.decideWatch': async ({ generation, input }) => {
      try {
        const owner = user(generation), { hit } = db.notices.get(owner, input.id);
        const sealed = 'version' in hit && hit.action.kind === 'run' && await closed(owner, hit);
        return decide(user(generation), input, sealed);
      }
      finally { publish('watches.changed', {}); }
    },
    // An observation of a removed channel or company system stays in the list as stopped, the channel's without a word of the conversation.
    'watches.list': ({ generation }) => {
      const owner = user(generation);
      return [...observer.list(owner), ...engine.list(owner).map(item => {
        const stopped = removed(item) && item.status === 'waiting' ? { ...item, status: 'cancelled' as const } : item;
        return commChannel.safeParse(item.source).success ? { ...stopped, condition: { event: item.condition.event }, action: { kind: 'notify' as const } } : stopped;
      })];
    },
    'watches.hits': ({ generation }) => engine.hits(user(generation)),
    'watches.create': ({ generation, input, runId }) => {
      const owner = user(generation);
      // A watch that nothing can ever trigger is refused instead of waiting in vain.
      if (removed(input)) throw new Error('Unavailable object');
      if (runId) linked(runId, input);
      return engine.create(owner, input, { creator: 'user', runId });
    },
    'watches.update': ({ generation, id, patch }) => {
      return engine.update(user(generation), id, patch);
    },
    'watches.cancel': ({ generation, id, revision }) => {
      const owner = user(generation);
      if (!observer.has(owner, id)) waits.cancelled(engine.cancel(owner, { id, revision }));
      else {
        // The window may show an older version, but the wish to stop is plain.
        const ended = observer.cancel(owner, { id, revision: observer.get(owner, id).revision });
        if (ended) waits.cancelled(ended);
      }
      return null;
    },
  };
  for (const { owner } of retired) if (owner === account.owner()) changed();
  return {
    session() { engine.session(); observations.session(); publish('watches.changed', {}); },
    /** The person changed how many observations or checks by Codex there may be. */
    limits: observer.refresh,
    engine, handlers: { ...handlers, ...observations.handlers }, tools: live ? chat.tools : events.tools, waits,
    /** Cards that wait for the person who is signed in: what an observation found, and what an agent proposes. */
    waiting() {
      const owner = account.owner();
      return owner ? db.observations.pending(owner) + db.watchRequests.list(owner).filter(card => card.status === 'pending' && observedOperation(card.proposal.operation)).length : 0;
    },
    async close() {
      powerMonitor.off('suspend', engine.suspend);
      powerMonitor.off('resume', engine.resume);
      await Promise.all([engine.close(), observations.close()]);
    },
  };
}
