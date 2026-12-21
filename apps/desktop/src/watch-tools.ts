import {sampleArea} from '@flow/integrations';
import type { Storage } from '@flow/db';
import { commChannel,type CommChannel,commThreadKey,watchInput,watchDefinition,type WatchInput, watchTools, type WatchOperation, type WatchProposal, type WatchView } from '@flow/shared';
import type { Watcher } from '@flow/watch';
import type { ToolContext } from '@flow/mcp';
import { toolCatalog } from './tool-catalog';

function snapshot(item: WatchView) {
  const value: Partial<WatchView> = { ...item };
  delete value.error;
  delete value.checkedAt;
  return watchDefinition.parse(value);
}

export function observationTools(engine: Watcher, current: () => string | undefined, db: Storage, changed: () => void,
  available:(owner:string,item:WatchInput)=>boolean=()=>false,
  // Outside the test profile a watch on an object no connection reads would wait in vain, so it is refused.
  connected = false) {
  const reachable = (owner:string,item:WatchInput) => !connected || commChannel.safeParse(item.source).success || available(owner,item);
  const readable = (owner:string,item:WatchInput) => !commChannel.safeParse(item.source).success || available(owner,item);
  function resolve(owner:string,channel:CommChannel,scope:string) {
    if (db.runs.mode!=='replay') throw new Error('Unavailable area');
    const {post,trigger}=sampleArea(channel);
    if (scope!==trigger.scope) throw new Error('Wrong scope');
    const store=db.comms(owner);
    const matches=store.list({generation:0,channel},target=>store.access(target).enabled &&
      commThreadKey(target)===commThreadKey(post.target)).rows;
    if (matches.length!==1) throw new Error('No unique source');
    const thread=store.get(matches[0]!.id);
    if (thread.posts.findLast(p=>!p.self)?.actor!==post.actor || !thread.posts.some(p=>p.externalId===post.externalId &&
        p.actor===post.actor && p.kind!=='deleted')) throw new Error('Unrelated conversation');
    return thread.id;
  }
  const { tools, add } = toolCatalog(watchTools);
  function context(ctx: ToolContext) {
    ctx.check();
    const { account, role, runId, threadId } = ctx.subject;
    if (!account || current() !== account || (!runId && ctx.subject.area !== 'watch') || role === 'assistant') throw new Error('Watch denied');
    const visible = (item: WatchView) => item.creator !== 'process' && readable(account,item) &&
      (role === 'chat' ? (!item.runId || item.creator === 'user') : item.runId === runId && item.threadId === threadId);
    function get(id: string) {
      const item = engine.get(account!, id);
      if (!visible(item)) throw new Error('Outside watch scope');
      return item;
    }
    const propose = (operation: WatchOperation) => {
      ctx.check();
      const result = db.watchRequests.request(account, { operation, role, threadId, runId });
      changed();
      return result;
    };
    return { owner: account, threadId, runId, visible, get, propose };
  }
  function project(item: WatchView) {
    const { id, source, target, project, condition, action, expiresAt, onExpiry, creator,
      revision, repeat, status, error, checkedAt } = item;
    return { id, source, target, project, condition, action, expiresAt, onExpiry, creator, revision, repeat, status, error, checkedAt };
  }
  add('watch_list', 'Наблюдения доступного профиля с фильтрами по источнику и объекту', (args, ctx) => {
    const { owner, visible } = context(ctx);
    const source=commChannel.safeParse(args.source);
    const target=source.success && args.target && args.target===sampleArea(source.data).trigger.scope ?
      resolve(owner,source.data,args.target) : args.target;
    const matches = engine.list(owner).filter(item => visible(item) &&
      (!args.source || item.source === args.source) && (!target || item.target === target));
    return { items: matches.slice(0, args.limit ?? 30).map(project), count: matches.length };
  });
  add('watch_get', 'Текущее условие, срок и состояние наблюдения', ({ id }, ctx) => project(context(ctx).get(id)));
  add('watch_create', 'Поставить наблюдение. Запуск процесса требует решения человека', (input, ctx) => {
    const { owner, threadId, runId, propose } = context(ctx);
    let args:WatchInput;
    const channel=commChannel.safeParse(input.source);
    if (channel.success && !watchInput.safeParse(input).success) {
      if (db.runs.mode!=='replay' || runId) throw new Error('Missing message context');
      args=watchInput.parse({...input,target:resolve(owner,channel.data,input.target)});
    } else args=input;
    if (!reachable(owner,args)) throw new Error('Unavailable object');
    if (!readable(owner,args) || commChannel.safeParse(args.source).success && runId &&
        db.comms(owner).stepFor(runId)?.id!==args.target) throw new Error('Missing access');
    if (ctx.decision === 'ask' || commChannel.safeParse(args.source).success && args.condition.meaning || args.action.kind !== 'notify' || args.onExpiry !== 'notify')
      return propose({ op: 'create', input: args });
    return project(engine.create(owner, args, { creator: 'agent', threadId, runId }));
  }, true);
  add('watch_update', 'Обновить срок или условие доступной версии наблюдения', ({ id, patch }, ctx) => {
    const { owner, get, propose } = context(ctx);
    const item = get(id);
    if (item.revision !== patch.revision || item.status !== 'waiting') throw new Error('Stale watch');
    if (ctx.decision === 'ask' || commChannel.safeParse(item.source).success && (patch.condition??item.condition).meaning || item.creator !== 'agent' || (patch.action ?? item.action).kind !== 'notify' ||
        (patch.onExpiry ?? item.onExpiry) !== 'notify' || item.action.kind !== 'notify' || item.onExpiry !== 'notify')
      return propose({ op: 'update', previous: snapshot(item), patch });
    return project(engine.update(owner, id, patch));
  }, true);
  add('watch_cancel', 'Снять наблюдение по номеру версии', (args, ctx) => {
    const { owner, get, propose } = context(ctx);
    const item = get(args.id);
    if (item.revision !== args.revision || item.status !== 'waiting') throw new Error('Stale watch');
    if (ctx.decision === 'ask' || item.creator !== 'agent') return propose({ op: 'cancel', previous: snapshot(item) });
    return project(engine.cancel(owner, args));
  }, true);
  function apply(owner: string, { operation, role, threadId, runId }: WatchProposal, requestId: string) {
    if (current() !== owner || db.permissions.policy(role, ('watch_' + operation.op) as keyof typeof watchTools) === 'deny') return false;
    if (runId && db.runs.find(runId)?.status !== 'running') return false;
    if (!readable(owner,operation.op==='create'?operation.input:operation.previous)) return false;
    if (operation.op === 'create') {
      if (!reachable(owner,operation.input)) return false;
      if (operation.input.expiresAt && Date.parse(operation.input.expiresAt) <= Date.now()) return false;
      engine.create(owner, operation.input, { creator: 'agent', threadId, runId }, requestId);
    } else {
      const { previous } = operation;
      const item = snapshot(engine.get(owner, previous.id));
      if (JSON.stringify(item) !== JSON.stringify(previous) || item.status !== 'waiting' || Date.parse(item.expiresAt) <= Date.now()) return false;
      if (operation.op === 'cancel') engine.cancel(owner, previous);
      else engine.update(owner, previous.id, operation.patch);
    }
    return true;
  }
  return { tools, apply };
}
