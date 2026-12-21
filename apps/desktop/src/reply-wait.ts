import type { Storage } from '@flow/db';
import type { RunQueue, StepContext } from '@flow/engine';
import { commChannel, jiraProjectOf, messageWatch, sameRevision, type GraphNode, type ReplyOutcome, type RunSummary, type WatchHit, type WatchView } from '@flow/shared';
import { exactReply, type Watcher } from '@flow/watch';

/** Outside the test profile a wait follows a comment on a named GitLab MR or Jira issue (S6-17.3b). */
export function companyWait({ source, target }: { source: string; target: string }) {
  return source === 'gitlab' ? /^mr-[1-9][0-9]{0,9}$/.test(target) : source === 'jira' && !!jiraProjectOf(target);
}

type Active = {
  owner: string;
  ref: Parameters<RunQueue['resumeWait']>[0];
  watch: WatchView;
  outcome?: ReplyOutcome;
  hit?:WatchHit;
  operation?:string;
  consumed?: boolean;
};

export function replyWaits(store: Storage['runs'], queue: Pick<RunQueue, 'resumeWait' | 'cancel'>,
  watches: Pick<Watcher, 'create' | 'cancelRun' | 'message'>, current: () => string | undefined, failed: () => void,
  database?:Pick<Storage,'comms'>, live = false) {
  const owners = new Map<string, string | undefined>();
  const pending = new Map<string, Active>();
  // A receipt may precede n8n's waiting status. Consume it once, only after
  // n8n has committed the pause and the queue has released its slot.
  function settle(item: Active) {
    const { runId } = item.ref;
    if (!item.outcome || item.consumed || pending.get(runId) !== item || store.get(runId).status !== 'waiting') return;
    item.consumed = true;
    if (owners.get(runId) !== item.owner || item.owner !== current()) return queue.cancel(runId);
    try { queue.resumeWait(item.ref, item.outcome); }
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
    // The test profile waits for its recorded MR. Outside it (S6-17.3b) a wait follows a comment on the
    // named merge request of the run's project or on the named issue.
    const events = { gitlab: 'mr.comment', jira: 'issue.comment' } as const;
    const { source, target } = node.parameters;
    if (live ? !companyWait(node.parameters) : source !== 'gitlab' || target !== 'mr-17')
      throw new Error('Inactive wait');
    const watch = watches.create(owner, {
      // An issue key names its own project; a merge request is one of the run's project.
      source, target, project: live ? (source === 'jira' && jiraProjectOf(target)) || run.event.project : 'billing', repeat: false, onExpiry: 'notify',
      condition: { event: events[source as keyof typeof events] }, action: { kind: 'notify' },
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
    if (!messages || !item?.consumed || !item.operation || !item.hit || item.owner!==owner ||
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
          try { watches.cancelRun(item.owner, item.watch.id, run.id); }
          catch { failed(); }
        }
      } else if (item && run.status === 'waiting') queueMicrotask(() => settle(item));
      // Only the initial admission may bind a user, even if an operator
      // updates the queue after logout and the same account signs in again.
      else if (!item && run.status === 'queued' && !owners.has(run.id)) owners.set(run.id, current());
    },
    received(owner: string, hit: WatchHit) {
      const item = hit.runId && pending.get(hit.runId);
      if (!item || item.owner !== owner || item.outcome || hit.creator !== 'process' ||
          hit.watchId !== item.watch.id || hit.revision !== item.watch.revision || hit.target!==item.watch.target ||
          hit.source!==item.watch.source || hit.expired===!!hit.eventId) return;
      item.hit=hit;
      item.outcome = hit.expired ? 'timeout' : 'reply';
      settle(item);
    },
    cancelled(watch: WatchView) {
      if (watch.runId && pending.get(watch.runId)?.watch.id === watch.id) queue.cancel(watch.runId);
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
