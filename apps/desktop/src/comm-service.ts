import type { CommunicationRuns } from './comm-workflow';
import type { MessageRouting } from './message-routing';
import { commCalendar } from './comm-calendar';
import { randomUUID } from 'node:crypto';
import { allowedLinks, codeProject, references, rewriteAnswer } from './comm-answers';
import { mrResponses } from './comm-mr';
import type { TelegramRecording } from './telegram-session';
import { sampleReply, sampleArea, telegram, replyBody, communicationDirectory, type LocalTransport, recordedDestination, commPage, matchesCommPage, subscriptions } from '@flow/integrations';
import { commCommand, commUpdate, type CommAccount, type CommDetail, type CommChannel, type CommTarget } from '@flow/shared';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import type { Handlers } from './gateway';
import type { startSources } from './sources';

import { commTriage, type CommSession, type CommJobs } from './comm-triage';
function privateFields(redactor: Redactor, value: unknown): boolean {
  if (typeof value === 'string') return redactor.containsSecret(value);
  return !!value && typeof value === 'object' && Object.values(value).some(v => privateFields(redactor,v));
}
export function commService(db: Storage, auth: CommSession, open: ReturnType<typeof startSources>['openStream'],
  redactor: Redactor, changed: () => void, jobs: CommJobs, transport: LocalTransport, tg?: TelegramRecording,
  statusChanged?: () => void, reschedule?: () => void, messages?: MessageRouting, accessChanged?:()=>void, workflow?:CommunicationRuns) {
  const mr = mrResponses(db,redactor);
  const profiles = communicationDirectory;
  let telegramAttempt = 0;
  const failures = new Map<CommChannel,'source' | 'storage'>();
  const syncing = new Map<CommChannel,string>();
  let closed = false;
  let sleeping = false;
  const previews = new Map<string,AbortController>();
  function abortPreviews() { for (const pending of previews.values()) pending.abort(); }
  const active = new Map<CommChannel, () => void>();
  function user(generation: number) {
    const owner = auth.owner(generation);
    if (closed || sleeping || !owner || db.runs.mode !== 'replay') throw new Error('Inactive session');
    return owner;
  }
  type Store = ReturnType<Storage['comms']>;
  function known(target: Pick<CommTarget,'channel' | 'connection'>) {
    return profiles.some(s => s.channel === target.channel && s.connection === target.connection);
  }
  function failed(target: CommTarget) {
    return subscriptions.some(p => p.connection === target.connection && p.channel === target.channel) && failures.has(target.channel);
  }
  function connected(channel: CommChannel) {
    return !closed && !sleeping && (channel !== 'telegram' || !!tg?.active(auth.owner(),auth.sessionId()));
  }
  function enableTelegram(owner: string, session: string, create: boolean) {
    if (!tg || sleeping || closed) throw new Error('Unavailable');
    return tg.open(owner,session,() => !closed && !sleeping && owner === auth.owner() && session === auth.sessionId(),create);
  }
  tg?.onFailure(() => {
    failures.set('telegram','storage');
    active.get('telegram')?.();
    queueMicrotask(() => { if (!closed) { accessChanged?.(); changed(); } });
  });
  const triage = commTriage(db, auth, jobs, redactor, target => known(target) && connected(target.channel), changed);
  async function sync(generation: number, channel: CommChannel) {
    const owner = user(generation);
    const session = auth.sessionId();
    const binding = subscriptions.find(s => s.channel === channel);
    if (!binding || !session || active.has(channel)) throw new Error('No stream');
    const store = db.comms(owner);
    const subscription = randomUUID();
    const link = { ...binding, subscription };
    let request: string = randomUUID();
    const permission = store.access(binding);
    if (!permission.enabled) throw new Error('Disabled subscription');
    if (channel === 'mail') transport.mailbox?.();
    if (channel === 'telegram') {
      await enableTelegram(owner,session,false);
      if (active.has(channel) || user(generation) !== owner || !connected(channel) ||
          store.access(binding).revision !== permission.revision) throw new Error('Expired access');
    }
    let after = store.cursor(binding, at => commPage(channel, binding.connection, at));
    const { port, active: current } = open();
    let dirty = false;
    try {
      await new Promise<void>((resolve, reject) => {
        function finish(ok = false) {
          if (active.get(channel) !== stop) return;
          active.delete(channel);
          clearTimeout(timer);
          port.removeAllListeners();
          try { port.postMessage(commCommand.parse({ jsonrpc: '2.0', method: 'comms.close', id: randomUUID(), params: link })); }
          catch { /* Disconnected peer. */ }
          port.close();
          if (ok) resolve(); else reject(new Error('Interrupted subscription'));
        }
        const stop = () => finish(false);
        const timer = setTimeout(stop, 10000);
        active.set(channel, stop);
        port.once('close', stop);
        port.on('message', ({ data }) => {
          try {
            if (active.get(channel) !== stop || !current() || user(generation) !== owner ||
                session !== auth.sessionId() || !connected(channel) || !store.access(binding).enabled || store.access(binding).revision !== permission.revision) return stop();
            const message = commUpdate.parse(data);
            if ('result' in message) {
              return finish(message.id === request && message.result.subscription === subscription &&
                message.result.accepted && !commPage(channel, link.connection, after));
            }
            const batch = message.params;
            if (batch.subscription !== subscription || batch.channel !== channel || batch.connection !== binding.connection ||
                batch.after !== after || !matchesCommPage(batch) || privateFields(redactor, batch)) return stop();
            if (store.ingest(batch, Date.now(), messages?.select).length && !batch.baseline) dirty = true;
            after = batch.next;
            request = randomUUID();
            port.postMessage(commCommand.parse({ jsonrpc: '2.0', id: request, method: 'comms.ack',
              params: { ...link, batch: batch.batch, next: after } }));
          } catch { stop(); }
        });
        try {
          port.start();
          port.postMessage(commCommand.parse({ jsonrpc: '2.0', id: request, method: 'comms.subscribe', params: { ...link, after } }));
        } catch { stop(); }
      });
      if (!closed && !sleeping && session === auth.sessionId() && auth.owner(generation) === owner) triage.resume();
    } finally {
      if (!closed && !sleeping && session === auth.sessionId() && auth.owner(generation) === owner) {
        if (dirty) { changed(); triage.kick(); }
      }
    }
  }
  async function refresh(generation: number, channel: CommChannel) {
    const owner = user(generation), session = auth.sessionId();
    const profile = subscriptions.find(p => p.channel === channel);
    if (!profile || !session || syncing.has(channel)) throw new Error('Busy');
    const store = db.comms(owner), access = store.access(profile);
    if (!access.enabled) throw new Error('Inactive channel');
    const rebuilding = store.rebuilding(profile);
    const ticket = randomUUID();
    syncing.set(channel,ticket);
    statusChanged?.();
    try {
      await sync(generation,channel);
      if (owner !== user(generation) || session !== auth.sessionId() || syncing.get(channel) !== ticket)
        throw new Error('Stale refresh');
      store.synced(profile,access.revision);
      failures.delete(channel);
      messages?.flush(); workflow?.reconcile();
      if (rebuilding) accessChanged?.();
      reschedule?.();
    } catch {
      if (syncing.get(channel) === ticket && owner === auth.owner(generation) && session === auth.sessionId())
        failures.set(channel,channel === 'telegram' && !connected(channel) ? 'storage' : 'source');
      throw new Error('Failed subscription');
    } finally {
      if (syncing.get(channel) === ticket) {
        syncing.delete(channel);
        if (!closed && owner === auth.owner(generation) && session === auth.sessionId()) statusChanged?.();
      }
    }
  }
  const allowed = (store: Store, target: CommTarget) => known(target) && connected(target.channel) && store.access(target).enabled;
  function dispatch(store: Store, operation: string) {
    const next = store.outbox.claim(operation, job => !!auth.owner() && allowed(store,job.target) && !privateFields(redactor,job),
      Date.now(),transport.limits,(target,item) => {
        try {
          return !!item.draft && (!workflow || workflow.valid(item)) && !failed(target) && recordedDestination(target,item) && allowedLinks(db,item,item.draft) &&
            mr.valid(auth.owner()!,item,item.draft);
        } catch { return false; }
      });
    if (!next) return;
    // The local adapter is synchronous. No await or transaction between this check and the call.
    let result;
    try { result = store.outbox.settle(operation,transport[next.action](next.job),Date.now(),next.action); }
    catch { result = store.outbox.settle(operation,'unknown'); }
    workflow?.decided(result);
    workflow?.reconcile();
    store.expireSteps();
    changed();
  }
  function recover() {
    const owner = auth.owner();
    if (!owner || !auth.sessionId() || closed || sleeping || db.runs.mode !== 'replay') return;
    const store = db.comms(owner);
    if (store.expireSteps()) changed();
    for (const operation of store.outbox.pending()) {
      try { dispatch(store, operation); } catch { /* A later session can reconcile the durable operation. */ }
    }
  }
  function resume() {
    if (closed || sleeping) return;
    triage.resume(); recover(); messages?.flush();
    const owner = auth.owner(), session = auth.sessionId();
    if (tg && owner && session && db.comms(owner).access(telegram).enabled && !connected('telegram')) {
      void enableTelegram(owner,session,false).then(() => {
        if (closed || !tg.active(owner,session)) return;
        triage.resume(); recover(); accessChanged?.(); messages?.flush(); reschedule?.(); changed();
      }).catch(() => { if (!closed && !sleeping && owner === auth.owner()) changed(); });
    }
  }
  async function preview<T>(ref: { generation: number; id: string; digest: string; version: number },
    work: (item: CommDetail,current: () => boolean,signal: AbortSignal) => Promise<T>) {
    const owner = user(ref.generation), session = auth.sessionId(), epoch = db.access.epoch();
    const store = db.comms(owner), item = store.get(ref.id);
    const controller = new AbortController();
    const current = () => {
      try {
        return !closed && !controller.signal.aborted && session === auth.sessionId() && owner === auth.owner(ref.generation) &&
          db.access.epoch() === epoch && ref.digest === store.get(ref.id).digest && allowed(store,item.target);
      } catch { return false; }
    };
    if (!session || item.version !== ref.version || !current() || privateFields(redactor,item) || previews.has(ref.id))
      throw new Error('Stale preview');
    const release = jobs.reserve();
    if (!release) throw new Error('No slot');
    previews.set(ref.id,controller);
    try {
      const result = await work(item,current,controller.signal);
      if (!current() || privateFields(redactor,result)) throw new Error('Reference expired');
      return result;
    } finally { previews.delete(ref.id); release(); }
  }
  function calendar(store: Store) {
    return commCalendar(store,target => allowed(store,target) && !failed(target));
  }
  function tick(now: number) {
    const owner = auth.owner();
    if (closed || sleeping || !owner || !auth.sessionId() || db.runs.mode !== 'replay') return;
    const store = db.comms(owner);
    const result = calendar(store).tick(now, !store.access(telegram).enabled || connected('telegram'));
    if (result.changed) changed();
    return result.next;
  }
  function grants() {
    const owner=auth.owner();
    if (closed || sleeping || !owner || !auth.sessionId()) return [];
    const store=db.comms(owner);
    return profiles.flatMap(profile=>{
      const access=store.access(profile);
      return access.enabled && connected(profile.channel)?[{...access,owner}]:[];
    });
  }
  const handlers: Handlers = {
    'comms.history':({generation,id,digest,version})=>{
      const store=db.comms(user(generation));
      const item=store.get(id);
      if (item.digest!==digest || item.version!==version || !allowed(store,item.target) || privateFields(redactor,item))
        throw new Error('Stale conversation');
      const history=store.history(id);
      const access=grants();
      const runs=history.runs.filter(run=>db.runs.visible(run,access));
      const entries=history.entries.map(entry=>entry.runId && !runs.includes(entry.runId)?
        {...entry,runId:undefined}:entry);
      return {entries,runs};
    },
    'comms.sampleReply': ({generation,id,version,digest})=>{
      const store=db.comms(user(generation));
      const item=store.get(id),post=sampleReply(item);
      if (!post || item.version!==version || item.digest!==digest || !allowed(store,item.target) || failed(item.target) ||
          privateFields(redactor,item) || privateFields(redactor,post)) throw new Error('Unavailable reply');
      store.receive(item,post,Date.now(),messages?.select);
      messages?.flush(); workflow?.reconcile(); changed();
      return null;
    },
    'comms.areas': () => subscriptions.map(s=>sampleArea(s.channel).trigger),
    'comms.rules': ({generation}) => {
      const view = calendar(db.comms(user(generation))).read();
      if (privateFields(redactor,view)) throw new Error('Private digest');
      return view;
    },
    'comms.setRules': ({generation,rules}) => {
      const store = db.comms(user(generation));
      calendar(store).update(rules);
      triage.pause(); triage.resume();
      reschedule?.(); changed();
      return null;
    },
    'comms.rewrite': input => preview(input,(item,_,signal) => rewriteAnswer(db,item,input.style,jobs.agent,redactor,signal)),
    'comms.verifyCode': input => preview(input,(item,current,signal) => {
      const project = codeProject(db,item);
      if (!project || !auth.communicationQuestion) throw new Error('No read access');
      return auth.communicationQuestion(project.revision,() => current() && codeProject(db,item)?.revision === project.revision,signal);
    }),
    'comms.candidates': ({ generation }) => mr.candidates(user(generation)),
    'comms.compose': ({ generation, runId, sender }) => {
      const id = mr.compose(user(generation),runId,sender);
      changed();
      return id;
    },
    'comms.accounts': ({ generation }) => {
      const store = db.comms(user(generation));
      return profiles.map((profile): CommAccount => {
        const access = store.access(profile);
        const personal = profile.purpose === 'personal';
        const loading = personal && syncing.has(profile.channel);
        const issue = personal && !loading ? failures.get(profile.channel) ??
          (access.enabled && !connected(profile.channel) ? 'storage' : undefined) : undefined;
        return {
          ...access, purpose:profile.purpose, scope:[...profile.scope], lastSync:store.lastSync(profile),
          state: loading ? 'syncing' : issue ? 'unavailable' : !access.enabled ? 'off' : 'ready',
          issue, imported: !access.revision && store.registered(profile),
        };
      });
    },
    'comms.configure': async ({ generation, access }) => {
      const owner = user(generation);
      const session = auth.sessionId();
      const store = db.comms(owner);
      if (!known(access)) throw new Error('Unknown subscription');
      if (access.channel === 'telegram') {
        if (!session || store.access(access).revision !== access.revision) throw new Error('Expired permission');
        const ticket = ++telegramAttempt;
        const narrower = store.access(access).enabled && access.enabled && !access.allowReply;
        if (narrower) {
          // A revocation must be durable even when unlocking the session fails.
          tg?.close();
        } else if (access.enabled) {
          // A confirmed reset removes the training session. Only an explicit
          // connection from the disabled state can create a missing record.
          try { await enableTelegram(owner,session,!store.access(access).enabled); }
          catch {
            if (ticket === telegramAttempt && !closed && owner === auth.owner(generation) && session === auth.sessionId() &&
                store.access(access).revision === access.revision) { failures.set('telegram','storage'); changed(); }
            throw new Error('Unavailable storage');
          }
          if (ticket !== telegramAttempt || !connected('telegram')) throw new Error('Inactive channel');
        } else {
          tg?.close();
          if (access.revision === 0) { failures.delete('telegram'); changed(); return null; }
        }
        if (owner !== user(generation) || session !== auth.sessionId()) throw new Error('Inactive');
      }
      store.configure(access);
      if (subscriptions.some(s => s.connection === access.connection)) {
        syncing.delete(access.channel);
        failures.delete(access.channel);
        active.get(access.channel)?.();
      }
      abortPreviews(); triage.pause(); resume(); reschedule?.(); accessChanged?.();
      changed();
      return null;
    },
    'comms.refresh': async ({ generation, channel }) => { await refresh(generation, channel); return null; },
    'comms.list': query => {
      const store = db.comms(user(query.generation));
      const list = store.list(query, target => allowed(store, target));
      if (privateFields(redactor, list)) throw new Error('Access denied');
      return list;
    },
    'inbox.decideMessage': ({ generation, input }) => {
      const store = db.comms(user(generation));
      const current = store.get(input.id);
      if (privateFields(redactor, current) || (input.decision === 'edit' && redactor.containsSecret(input.text)))
        throw new Error('Private content');
      if (input.decision === 'check') {
        if (current.status !== 'unknown' || current.digest !== input.digest || current.version !== input.version ||
            !current.operation || !allowed(store,current.target)) throw new Error('Stale operation');
        dispatch(store,current.operation);
        return null;
      }
      if (workflow && !workflow.valid(current)) throw new Error('Expired workflow step');
      if (input.decision === 'approve' && failed(current.target)) throw new Error('Offline channel');
      if (current.channel === 'mail' && (input.decision === 'edit' || input.decision === 'approve') &&
          !replyBody(input.decision === 'edit' ? input.text : current.draft ?? '')) throw new Error('Unexpected header');
      if ((input.decision === 'edit' || input.decision === 'approve') &&
          !mr.valid(user(generation),current,input.decision === 'edit' ? input.text : current.draft))
        throw new Error('Invalid draft reference');
      if ((input.decision === 'edit' || input.decision === 'approve') &&
          !allowedLinks(db,current,input.decision === 'edit' ? input.text : current.draft ?? '')) throw new Error('Unverified URL');
      const next = store.decide(input, target => allowed(store, target) && (input.decision !== 'approve' || recordedDestination(target,current)), Date.now(), transport.limits);
      if (input.decision === 'approve' && next.operation) recover();
      else if (input.decision==='reject') workflow?.decided(next);
      if (input.decision === 'later' || input.decision === 'resume') reschedule?.();
      changed();
      return null;
    },
    'comms.get': ({ generation, id }) => {
      const store = db.comms(user(generation));
      const item = store.get(id);
      if (!allowed(store, item.target) || privateFields(redactor, item)) throw new Error('Access denied');
      const retryAt = store.outbox.wait(item.target,transport.limits);
      const links = references(db,item);
      if (privateFields(redactor,links)) throw new Error('Private reference');
      return { ...item, ...sampleReply(item) && {sampleReply:true as const}, ...retryAt && { retryAt }, ...links.length && { links }, ...codeProject(db,item) && { codeAvailable:true } };
    },
  };
  function revoke() { telegramAttempt++; failures.clear(); syncing.clear(); abortPreviews(); tg?.close(); triage.pause(); for (const stop of [...active.values()]) stop(); }
  return { handlers, grants, revoke, resume, connected, abortPreviews, tick, kick: triage.kick,
    suspend() { sleeping = true; revoke(); },
    wake() { sleeping = false; resume(); },
    close() { closed = true; tg?.onFailure(); revoke(); return triage.close(); } };
}
