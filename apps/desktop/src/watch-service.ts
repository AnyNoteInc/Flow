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
import { commChannel,companyWatchable,sourceKind,standardLimits,type PollableConnection,type CommChannel,type WatchHit } from '@flow/shared';
import type { EventChannel, FlowEvents, WatchInput } from '@flow/shared';
import type { Handlers } from './gateway';

export interface WatchAccount {
  owner: (generation?: number) => string | undefined;
  checkWatch: WatchOptions['check'];
}
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

// The recorded objects of the test profile. Outside it a watch follows what a saved connection reads (S6-17.3e3).
function recorded(item: WatchInput) {
  if (item.project !== 'billing') return false;
  switch (item.source) {
    case 'jira': return item.target === (item.condition.event === 'jql.added' ? 'billing-open' : 'PAY-241');
    case 'gitlab': return item.target === 'mr-17';
    case 'sentry': return item.target === '241';
  }
}

export function watchService(db: Storage, account: WatchAccount, publish: Publish, logs: SessionLogger, redactor: Redactor,
  catalog: WorkflowCatalog, deploy: WorkflowDeployments, start: SessionStart, queue: RunQueue,connected:(channel:CommChannel)=>boolean,
  company?: () => PollableConnection[]) {
  const available = (item: WatchInput) => company ? companyWatchable(company(), item) : recorded(item);
  function user(generation: number) {
    const owner = account.owner(generation);
    if (!owner) throw new Error('Session changed');
    return owner;
  }
  let replies: ReplyWaits | undefined = undefined;
  function permitted(owner:string,item:WatchInput) {
    const tracker=sourceKind.safeParse(item.source);
    if (tracker.success) return !!available(item) && db.access.enabled(tracker.data);
    try {
      const store=db.comms(owner);
      const thread=store.get(item.target);
      return connected(thread.channel) && thread.status!=='removed' && thread.channel===item.source && store.access(thread.target).enabled;
    } catch { return false; }
  }
  function visible(owner:string,hit:WatchHit) {
    if (!commChannel.safeParse(hit.source).success) return true;
    try {
      const item=db.watches.get(owner,hit.watchId);
      if (!permitted(owner,item) || owner!==account.owner() || redactor.containsSecret(hit.summary)) return false;
      const store=db.comms(owner);
      const event=hit.eventId && store.events.read(hit.eventId);
      if (!hit.accessRevision || store.access(store.get(hit.target).target).revision!==hit.accessRevision) return false;
      return hit.expired || !!event && event.thread===item.target && event.revision===store.access(event.post.target).revision;
    } catch { return false; }
  }
  const engine = createWatcher({
    store: db.watches, limits: () => db.getSettings('watches').watchLimits ?? standardLimits,
    current: account.owner, permitted, telegramReady:()=>connected('telegram'),
    check: account.checkWatch, sensitive: text => redactor.containsSecret(text),
    failed: () => logs.log('error', 'watch.failed', 'Не удалось проверить наблюдения'),
    notify(owner, hit) {
      if (owner && hit) replies?.received(owner, hit);
      if (owner && owner !== account.owner()) return;
      if (owner && hit && visible(owner,hit)) publish('watch.hit', { watchId: hit.watchId, expired: hit.expired });
      publish('watches.changed', {});
    },
  });
  const waits = replyWaits(db.runs, queue, engine, account.owner,
    () => logs.log('error', 'watch.cancel.failed', 'Не удалось завершить ожидание ответа'), db, db.runs.mode !== 'replay');
  replies = waits;
  powerMonitor.on('suspend', engine.suspend);
  powerMonitor.on('resume', engine.resume);

  function linked(id: string, input: WatchInput) {
    const { event } = db.runs.get(id);
    if (commChannel.safeParse(input.source).success) {
      const owner=account.owner();
      if (!owner) throw new Error('Inactive');
      const store=db.comms(owner);
      if (store.stepFor(id)?.id!==input.target && store.events.read(event.externalId??'')?.thread!==input.target)
        throw new Error('Unrelated conversation');
      return;
    }
    if (event.source !== 'sentry' || event.project !== input.project ||
        !((input.source === 'jira' && event.issue?.shortId === input.target) ||
          (input.source === 'sentry' && event.issue?.externalId === input.target))) throw new Error('Unrelated run');
  }

  function fresh(owner:string,hit:WatchHit) {
    if (!visible(owner,hit)) return false;
    if (!commChannel.safeParse(hit.source).success) return true;
    const watch=db.watches.get(owner,hit.watchId);
    const current=db.comms(owner).get(hit.target);
    return hit.messageDigest===current.digest && (watch.status==='waiting' ?
      watch.repeat && watch.revision===hit.revision && Date.parse(watch.expiresAt)>Date.now() :
      watch.status===(hit.expired?'expired':'triggered') && watch.revision===hit.revision+1);
  }
  const decide = watchDecisions(db, catalog, deploy, account.owner, start,visible,fresh);
  const changed = () => publish('watches.changed', {});
  const { tools, apply } = observationTools(engine, account.owner, db, changed,permitted, !!company);
  const handlers: Handlers = {
    'inbox.watchRequests': ({ generation }) => {
      const owner=user(generation);
      return db.watchRequests.list(owner).filter(({proposal:{operation}})=>{
        const item=operation.op==='create'?operation.input:operation.previous;
        return !commChannel.safeParse(item.source).success || permitted(owner,item);
      });
    },
    'inbox.decideWatchRequest': ({ generation, input }) => {
      const owner = user(generation);
      const {operation}=db.watchRequests.get(owner,input.id).proposal;
      const source=operation.op==='create'?operation.input:operation.previous;
      if (commChannel.safeParse(source.source).success && !permitted(owner,source)) throw new Error('Disconnected');
      const result = db.watchRequests.decide(owner, input, (proposal, id) => apply(owner, proposal, id));
      changed();
      return result;
    },
    'inbox.replyToWatch':({generation,notice,item})=>{
      const owner=user(generation);
      const card=db.notices.get(owner,notice.id);
      const store=db.comms(owner),thread=store.get(item.id);
      if (card.digest!==notice.digest || card.version!==notice.version || card.status!=='pending' || card.launch || card.hit.creator==='process' ||
          !fresh(owner,card.hit) || card.hit.target!==thread.id || card.hit.source!==thread.channel ||
          thread.digest!==item.digest || thread.version!==item.version) throw new Error('Stale note');
      const draft=card.hit.action.kind==='draft'?'Подскажите, пожалуйста, есть ли новости по нашему вопросу?':undefined;
      if (draft && redactor.containsSecret(draft)) throw new Error('Unsafe reminder');
      const id= db.notices.consume(owner,notice,()=>store.followUp(thread,draft).id);
      publish('comms.changed',null);changed();
      return id;
    },
    'inbox.continueWatch':({generation,notice})=>{
      const owner=user(generation);
      const card=db.notices.get(owner,notice.id);
      const watch=db.watches.get(owner,card.hit.watchId);
      if (!commChannel.safeParse(watch.source).success || watch.status==='waiting' || watch.creator==='process' ||
          card.launch || !fresh(owner,card.hit)) throw new Error('Expired notice');
      const {source,project,target,condition,repeat,onExpiry}=watch;
      return db.notices.consume(owner,notice,()=>engine.create(owner,{source,project,target,condition,repeat,onExpiry,
        action:{kind:'notify'}},{creator:'user'}).id);
    },
    'inbox.watches': ({ generation }) => {
      const owner=user(generation);
      return db.notices.list(owner).filter(card=>visible(owner,card.hit));
    },
    'inbox.decideWatch': ({ generation, input }) => {
      try { return decide(user(generation), input); }
      finally { publish('watches.changed', {}); }
    },
    'watches.list': ({ generation }) => {
      const owner=user(generation);
      return engine.list(owner).map(w=>commChannel.safeParse(w.source).success && !permitted(owner,w)?
        {...w,error:'denied' as const,condition:{event:w.condition.event},action:{kind:'notify' as const}}:w);
    },
    'watches.hits': ({ generation }) => {
      const owner=user(generation);
      return engine.hits(owner).filter(hit=>visible(owner,hit));
    },
    'watches.create': ({ generation, input, runId,message }) => {
      const owner = user(generation);
      if (commChannel.safeParse(input.source).success) {
        const current=db.comms(owner).get(input.target);
        if (message?.id!==current.id || message.digest!==current.digest || message.version!==current.version ||
            !permitted(owner,input)) throw new Error('Conversation changed');
      } else if (message) throw new Error('Not a message');
      // A watch that nothing can ever trigger is refused outside the test profile instead of waiting in vain.
      if (company && !commChannel.safeParse(input.source).success && !permitted(owner,input)) throw new Error('Unavailable object');
      if (runId) linked(runId, input);
      return engine.create(owner, input, { creator: 'user', runId });
    },
    'watches.update': ({ generation, id, patch }) => {
      const owner=user(generation),watch=engine.get(owner,id);
      if (commChannel.safeParse(watch.source).success && !permitted(owner,watch)) throw new Error('Denied');
      return engine.update(owner,id,patch);
    },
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
