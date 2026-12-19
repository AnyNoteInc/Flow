import { randomUUID } from 'node:crypto';
import { mrResponses } from './comm-mr';
import type { TelegramRecording } from './telegram-session';
import { telegram, replyBody, noticeBot, type LocalTransport, recordedDestination, commPage, matchesCommPage, subscriptions } from '@flow/integrations';
import { commCommand, commUpdate, type CommChannel, type CommTarget } from '@flow/shared';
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
  redactor: Redactor, changed: () => void, jobs: CommJobs, transport: LocalTransport, tg?: TelegramRecording) {
  const mr = mrResponses(db,redactor);
  const profiles = [...subscriptions,noticeBot];
  let closed = false;
  const active = new Map<CommChannel, () => void>();
  function user(generation: number) {
    const owner = auth.owner(generation);
    if (closed || !owner || db.runs.mode !== 'replay') throw new Error('Inactive session');
    return owner;
  }
  type Store = ReturnType<Storage['comms']>;
  function known(target: Pick<CommTarget,'channel' | 'connection'>) {
    return profiles.some(s => s.channel === target.channel && s.connection === target.connection);
  }
  function connected(channel: CommChannel) {
    return channel !== 'telegram' || !!tg?.active(auth.owner(),auth.sessionId());
  }
  function enableTelegram(owner: string, session: string, create: boolean) {
    if (!tg) throw new Error('Unavailable');
    return tg.open(owner,session,() => !closed && owner === auth.owner() && session === auth.sessionId(),create);
  }
  tg?.onFailure(() => {
    active.get('telegram')?.();
    queueMicrotask(() => { if (!closed) changed(); });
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
    let after = store.cursor(binding);
    const permission = store.access(binding);
    if (!permission.enabled) throw new Error('Disabled subscription');
    if (channel === 'mail') transport.mailbox?.();
    if (channel === 'telegram') {
      await enableTelegram(owner,session,false);
      if (active.has(channel) || user(generation) !== owner || !connected(channel) ||
          store.access(binding).revision !== permission.revision) throw new Error('Expired access');
    }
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
            if (store.ingest(batch).length && !batch.baseline) dirty = true;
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
      if (!closed && session === auth.sessionId() && auth.owner(generation) === owner) triage.resume();
    } finally {
      if (!closed && session === auth.sessionId() && auth.owner(generation) === owner) {
        if (dirty) { changed(); triage.kick(); }
      }
    }
  }
  const allowed = (store: Store, target: CommTarget) => known(target) && connected(target.channel) && store.access(target).enabled;
  function dispatch(store: Store, operation: string) {
    const next = store.outbox.claim(operation, (job, item) => {
      const owner = auth.owner();
      return !!owner && allowed(store, job.target) && !privateFields(redactor, job) && mr.valid(owner,item,job.text);
    },Date.now(),transport.limits,recordedDestination);
    if (!next) return;
    // The local adapter is synchronous. No await or transaction between this check and the call.
    try {
      const result = transport[next.action](next.job);
      store.outbox.settle(operation, result, Date.now(), next.action);
    } catch {
      store.outbox.settle(operation, 'unknown');
    }
    changed();
  }
  function recover() {
    const owner = auth.owner();
    if (!owner || !auth.sessionId() || closed || db.runs.mode !== 'replay') return;
    const store = db.comms(owner);
    for (const operation of store.outbox.pending()) {
      try { dispatch(store, operation); } catch { /* A later session can reconcile the durable operation. */ }
    }
  }
  function resume() {
    triage.resume(); recover();
    const owner = auth.owner(), session = auth.sessionId();
    if (tg && owner && session && db.comms(owner).access(telegram).enabled && !connected('telegram')) {
      void enableTelegram(owner,session,false).then(() => {
        if (closed || !tg.active(owner,session)) return;
        triage.resume(); recover(); changed();
      }).catch(() => { if (!closed && owner === auth.owner()) changed(); });
    }
  }
  const handlers: Handlers = {
    'comms.candidates': ({ generation }) => mr.candidates(user(generation)),
    'comms.compose': ({ generation, runId, sender }) => {
      const id = mr.compose(user(generation),runId,sender);
      changed();
      return id;
    },
    'comms.accounts': ({ generation }) => {
      const store = db.comms(user(generation));
      return profiles.map(profile => ({ ...store.access(profile), purpose: profile === noticeBot ? 'notices' as const : 'personal' as const }));
    },
    'comms.configure': async ({ generation, access }) => {
      const owner = user(generation);
      const session = auth.sessionId();
      const store = db.comms(owner);
      if (!known(access)) throw new Error('Unknown subscription');
      if (access.channel === 'telegram') {
        if (!session || store.access(access).revision !== access.revision) throw new Error('Expired permission');
        if (access.enabled) {
          await enableTelegram(owner,session,access.revision === 0);
          if (!connected('telegram')) throw new Error('Inactive channel');
        } else {
          tg?.close();
          if (access.revision === 0) return null;
        }
        if (owner !== user(generation) || session !== auth.sessionId()) throw new Error('Inactive');
      }
      store.configure(access);
      active.get(access.channel)?.();
      triage.pause(); resume();
      changed();
      return null;
    },
    'comms.refresh': async ({ generation, channel }) => { await sync(generation, channel); return null; },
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
      if (current.channel === 'mail' && (input.decision === 'edit' || input.decision === 'approve') &&
          !replyBody(input.decision === 'edit' ? input.text : current.draft ?? '')) throw new Error('Unexpected header');
      if ((input.decision === 'edit' || input.decision === 'approve') &&
          !mr.valid(user(generation),current,input.decision === 'edit' ? input.text : current.draft))
        throw new Error('Invalid draft reference');
      const next = store.decide(input, target => allowed(store, target) && (input.decision !== 'approve' || recordedDestination(target,current)), Date.now(), transport.limits);
      if (next.operation) recover();
      changed();
      return null;
    },
    'comms.get': ({ generation, id }) => {
      const store = db.comms(user(generation));
      const item = store.get(id);
      if (!allowed(store, item.target) || privateFields(redactor, item)) throw new Error('Access denied');
      const retryAt = store.outbox.wait(item.target,transport.limits);
      return retryAt ? { ...item, retryAt } : item;
    },
  };
  function revoke() { tg?.close(); triage.pause(); for (const stop of [...active.values()]) stop(); }
  return { handlers, revoke, resume, kick: triage.kick,
    close() { closed = true; tg?.onFailure(); revoke(); return triage.close(); } };
}
