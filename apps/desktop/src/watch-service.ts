import type { RunQueue } from '@flow/engine';
import { replyWaits, type ReplyWaits } from './reply-wait';
import type { SessionStart } from './session-runs';
import { watchDecisions } from './watch-decisions';
import { observationTools } from './watch-tools';
import type { WorkflowDeployments } from './deployments';
import type { WorkflowCatalog } from './workflow-catalog';
import { powerMonitor } from 'electron';
import { createWatcher, type WatchOptions } from '@flow/watch';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { standardLimits } from '@flow/shared';
import type { EventChannel, FlowEvents, WatchDefinition, WatchInput } from '@flow/shared';
import type { Handlers } from './gateway';

export interface WatchAccount {
  owner: (generation?: number) => string | undefined;
  checkWatch: WatchOptions['check'];
}
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

// TODO(open-question-5, open-question-7): replace the local object catalogue
// with per-connection access checks before enabling any real source.
function available(item: WatchDefinition) {
  if (item.project !== 'billing') return false;
  switch (item.source) {
    case 'jira': return item.target === (item.condition.event === 'jql.added' ? 'billing-open' : 'PAY-241');
    case 'gitlab': return item.target === 'mr-17';
    case 'sentry': return item.target === '241';
  }
}

export function watchService(db: Storage, account: WatchAccount, publish: Publish, logs: SessionLogger, redactor: Redactor,
  catalog: WorkflowCatalog, deploy: WorkflowDeployments, start: SessionStart, queue: RunQueue) {
  function user(generation: number) {
    const owner = account.owner(generation);
    if (!owner) throw new Error('Session changed');
    return owner;
  }
  let replies: ReplyWaits | undefined = undefined;
  const engine = createWatcher({
    store: db.watches, limits: () => db.getSettings('watches').watchLimits ?? standardLimits,
    current: account.owner, permitted: (_, item) => available(item) && db.access.enabled(item.source),
    check: account.checkWatch, sensitive: text => redactor.containsSecret(text),
    failed: () => logs.log('error', 'watch.failed', 'Не удалось проверить наблюдения'),
    notify(owner, hit) {
      if (owner && hit) replies?.received(owner, hit);
      if (owner && owner !== account.owner()) return;
      if (hit) publish('watch.hit', { watchId: hit.watchId, expired: hit.expired });
      publish('watches.changed', {});
    },
  });
  const waits = replyWaits(db.runs, queue, engine, account.owner,
    () => logs.log('error', 'watch.cancel.failed', 'Не удалось завершить ожидание ответа'));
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
  const { tools, apply } = observationTools(engine, account.owner, db, changed);
  const handlers: Handlers = {
    'inbox.watchRequests': ({ generation }) => db.watchRequests.list(user(generation)),
    'inbox.decideWatchRequest': ({ generation, input }) => {
      const owner = user(generation);
      const result = db.watchRequests.decide(owner, input, (proposal, id) => apply(owner, proposal, id));
      changed();
      return result;
    },
    'inbox.watches': ({ generation }) => db.notices.list(user(generation)),
    'inbox.decideWatch': ({ generation, input }) => {
      try { return decide(user(generation), input); }
      finally { publish('watches.changed', {}); }
    },
    'watches.list': ({ generation }) => engine.list(user(generation)),
    'watches.hits': ({ generation }) => engine.hits(user(generation)),
    'watches.create': ({ generation, input, runId }) => {
      const owner = user(generation);
      if (runId) linked(runId, input);
      return engine.create(owner, input, { creator: 'user', runId });
    },
    'watches.update': ({ generation, id, patch }) => engine.update(user(generation), id, patch),
    'watches.cancel': ({ generation, id, revision }) => {
      waits.cancelled(engine.cancel(user(generation), { id, revision }));
      return null;
    },
  };
  return {
    session() { engine.session(); publish('watches.changed', {}); },
    engine, handlers, tools, waits,
    async close() {
      powerMonitor.off('suspend', engine.suspend);
      powerMonitor.off('resume', engine.resume);
      await engine.close();
    },
  };
}
