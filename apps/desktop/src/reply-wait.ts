import type { Storage } from '@flow/db';
import type { RunQueue, StepContext } from '@flow/engine';
import { commChannel, messageWatch, observedWait, sameRevision, type GraphNode, type ObservationHit, type ObservationView, type ObservedWait, type ReplyOutcome, type RunSummary, type WatchHit, type WatchView } from '@flow/shared';
import { exactReply, type Watcher } from '@flow/watch';

type Active = {
  owner: string;
  ref: Parameters<RunQueue['resumeWait']>[0];
  /** `failed`: what the run waits for cannot be read, and no reading later will help (S8-10). */
  outcome?: ReplyOutcome | 'failed';
  watch: WatchView;
  hit?:WatchHit;
  operation?:string;
  consumed?: boolean;
} | {
  owner: string; ref: Parameters<RunQueue['resumeWait']>[0]; outcome?: ReplyOutcome | 'failed'; consumed?: boolean;
  observation: ObservationView; found?: ObservationHit;
};
/** A run waits for an observation of anything (S8-10). */
export interface ObservedWaits {
  start: (owner: string, run: RunSummary, name: string, parameters: ObservedWait) => ObservationView;
  cancelRun: (owner: string, id: string, run: string) => void;
}

export function replyWaits(store: Storage['runs'], queue: Pick<RunQueue, 'resumeWait' | 'cancel' | 'fail'>,
  watches: Pick<Watcher, 'create' | 'cancelRun' | 'message'>, current: () => string | undefined, failed: () => void,
  database?:Pick<Storage,'comms'>, observed?: ObservedWaits) {
  const owners = new Map<string, string | undefined>();
  const pending = new Map<string, Active>();
  // A receipt may precede n8n's waiting status. Consume it once, only after
  // n8n has committed the pause and the queue has released its slot.
  function settle(item: Active) {
    const { runId } = item.ref;
    if (!item.outcome || item.consumed || pending.get(runId) !== item || store.get(runId).status !== 'waiting') return;
    item.consumed = true;
    if (owners.get(runId) !== item.owner || item.owner !== current()) return queue.cancel(runId);
    if (item.outcome === 'failed') return queue.fail(runId);
    const summary = 'observation' in item ? item.outcome === 'timeout' ? 'Срок истёк, условие не выполнилось' :
      ('Условие выполнено. ' + (item.found?.summary ?? '')).slice(0, 500) : undefined;
    try { queue.resumeWait(item.ref, item.outcome, ...summary === undefined ? [] : [summary]); }
    catch { queue.cancel(runId); }
  }
  function register({ run, request, signal, previous }: StepContext, node: Extract<GraphNode, { type: 'wait'|'awaitReply' }>) {
    signal.throwIfAborted();
    const owner = owners.get(run.id);
    const step = store.activeStep(run.id);
    if (!owner || owner !== current() || !run.version || pending.has(run.id) || step?.kind !== 'wait' ||
        step.nodeId !== node.id || request.nodeId !== node.id || request.executionId !== store.binding(run.id).executionId ||
        request.preview || request.runId!==run.id || request.kind!=='wait' || step.status!=='running' ||
        !sameRevision(run.version,store.get(run.id).version)) throw new Error('Inactive wait');
    const ref = {runId:run.id,nodeId:node.id,stepId:step.id,executionId:request.executionId,version:run.version};
    if (node.type==='awaitReply') {
      const messages=database?.comms(owner);
      const binding=messages?.stepFor(run.id);
      const sent=previous.at(-1);
      const channel=commChannel.parse(run.event.source);
      if (!messages || !binding?.operation || binding.watch || binding.cursor===null || binding.delivered===null ||
          sent?.kind!=='communicate' || sent.status!=='completed' || sent.id!==binding.step || sent.nodeId!==binding.node ||
          binding.execution!==ref.executionId || binding.event!==run.event.externalId ||
          binding.version!==run.version.digest || messages.events.read(binding.event)?.thread!==binding.id)
        throw new Error('No delivery for this execution');
      const watch=watches.create(owner,{...messageWatch(channel,binding.id),
        expiresAt:new Date(Date.now()+node.parameters.timeoutSeconds*1000).toISOString()},
        {creator:'process',runId:run.id});
      pending.set(run.id,{owner,watch,ref,operation:binding.operation});
      if (watch.error) throw new Error('Unavailable reply source');
      // Replay the gap even when the shared observer already acknowledged the event.
      for (const id of messages.events.notices(binding.cursor,binding.id)) watches.message(owner,id);
      return;
    }
    if (observedWait(node.parameters)) {
      if (!observed) throw new Error('Inactive wait');
      pending.set(run.id, { owner, ref, observation: observed.start(owner, run, node.name, node.parameters) });
      return;
    }
    // Only the training profile still waits for its recorded MR: the company connections of this form are gone (S8-10).
    const { source, target } = node.parameters;
    if (store.mode !== 'replay' || source !== 'gitlab' || target !== 'mr-17') throw new Error('Inactive wait');
    const watch = watches.create(owner, {
      source, target, project: 'billing', repeat: false, onExpiry: 'notify',
      condition: { event: 'mr.comment' }, action: { kind: 'notify' },
      expiresAt: new Date(Date.now() + node.parameters.timeoutMinutes * 60_000).toISOString(),
    }, { creator: 'process', runId: run.id });
    pending.set(run.id, { owner, watch, ref });
    if (watch.error === 'denied') throw new Error('Watch refused');
  }
  function response({run,request,signal,previous}:StepContext) {
    signal.throwIfAborted();
    const item=pending.get(run.id), step=previous.at(-1);
    const owner=current();
    const messages=owner && database?.comms(owner);
    if (!messages || !item?.consumed || 'observation' in item || item.outcome === 'failed' || !item.operation || !item.hit || item.owner!==owner ||
        item.outcome!==request.response || !item.outcome || request.runId!==run.id || request.kind!=='compose' ||
        request.executionId!==item.ref.executionId || !sameRevision(item.ref.version,run.version) ||
        step?.id!==item.ref.stepId || step.nodeId!==item.ref.nodeId || step.status!=='completed')
      throw new Error('Unexpected reply');
    const binding=messages.stepFor(run.id);
    const {hit}=item;
    if (!binding || binding.cursor===null || binding.delivered===null || binding.watch!==hit.watchId || binding.operation!==item.operation ||
        binding.id!==hit.target || binding.execution!==request.executionId || binding.event!==run.event.externalId ||
        binding.version!==run.version?.digest || hit.source!==run.event.source) throw new Error('Changed receipt');
    const origin=messages.events.read(binding.event);
    const access=origin && messages.access(origin.post.target);
    if (!origin || !access?.enabled || !access.allowReply || access.revision!==origin.revision ||
        hit.accessRevision!==origin.revision) throw new Error('Access changed');
    if (hit.expired) return {outcome:'timeout' as const,thread:binding.id,operation:item.operation};
    const event=hit.eventId && messages.events.read(hit.eventId);
    if (!event || event.post.at<=binding.delivered || event.revision!==origin.revision || event.sequence<=binding.cursor ||
        !exactReply(item.watch,origin.post,event)) throw new Error('Reply changed');
    return {outcome:'reply' as const,post:event.post,thread:binding.id,operation:item.operation};
  }
  return {
    register,response,
    changed(run: RunSummary) {
      if (!run.version) return;
      const item = pending.get(run.id);
      if (run.finishedAt) {
        owners.delete(run.id);
        pending.delete(run.id);
        // A lost execution leaves an ordinary notification for its owner.
        if (item && (run.status === 'cancelled' || run.status === 'failed')) {
          try {
            if ('observation' in item) observed?.cancelRun(item.owner, item.observation.id, run.id);
            else watches.cancelRun(item.owner, item.watch.id, run.id);
          }
          catch { failed(); }
        }
      } else if (item && run.status === 'waiting') queueMicrotask(() => settle(item));
      // Only the initial admission may bind a user, even if an operator
      // updates the queue after logout and the same account signs in again.
      else if (!item && run.status === 'queued' && !owners.has(run.id)) owners.set(run.id, current());
    },
    received(owner: string, hit: WatchHit) {
      const item = hit.runId && pending.get(hit.runId);
      if (!item || 'observation' in item || item.owner !== owner || item.outcome || hit.creator !== 'process' ||
          hit.watchId !== item.watch.id || hit.revision !== item.watch.revision || hit.target!==item.watch.target ||
          hit.source!==item.watch.source || hit.expired===!!hit.eventId) return;
      item.hit=hit;
      item.outcome = hit.expired ? 'timeout' : 'reply';
      settle(item);
    },
    /** The same for an observation of anything: a server that does not answer now may answer later, a closed door will not. */
    observed(owner: string, hit: ObservationHit) {
      const item = hit.runId && pending.get(hit.runId);
      if (!item || !('observation' in item) || item.owner !== owner || item.outcome || hit.creator !== 'process' ||
          hit.watchId !== item.observation.id || hit.revision !== item.observation.revision) return;
      if (hit.trouble && !['signin', 'access', 'gone', 'variable', 'sends', 'unsupported'].includes(hit.trouble)) return;
      item.found = hit;
      item.outcome = hit.trouble ? 'failed' : hit.expired ? 'timeout' : 'reply';
      settle(item);
    },
    /** What a run waited for, for its next steps: the title and the facts, not the text that was read. */
    found(run: string) {
      const item = pending.get(run);
      return item && 'observation' in item && item.outcome === 'reply' ? item.found : undefined;
    },
    cancelled(watch: { id: string; runId?: string }) {
      const item = watch.runId && pending.get(watch.runId);
      if (item && ('observation' in item ? item.observation : item.watch).id === watch.id) queue.cancel(watch.runId!);
    },
    revoke() {
      for (const id of owners.keys()) owners.set(id, undefined);
      for (const [id, item] of [...pending]) {
        item.consumed = true;
        try { queue.cancel(id); } catch { failed(); }
      }
    },
  };
}
export type ReplyWaits = ReturnType<typeof replyWaits>;
