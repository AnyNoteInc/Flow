import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import { ExternalReadError, ToolRefusal } from '@flow/mcp';
import { maxOwnToolCards, maxToolCards, toolAlias, type ServerCard, type ToolCard, type ToolCardReason, type ToolChoice, type ToolOutcome, type ToolSubject } from '@flow/shared';
import type { Decision } from './computer-access';
import type { McpServers } from './mcp-servers';
import type { StoredTool } from './server-tools';

// S8-06: a call that asks does not wait inside the call. The core keeps it, the person decides, and the core makes exactly
// this call once. A server the person switched off or changed meanwhile gets nothing.

type Answer = Awaited<ReturnType<McpServers['call']>>;
/** A card nobody has to answer any more: what became of it, and the answer of the server when there is one. */
export interface Decided { card: ToolCard; subject: ToolSubject; status: Exclude<ToolCard['status'], 'pending' | 'applying'>; result?: Answer }
interface Stored {
  owner: string; subject: ToolSubject; server: ServerCard; tool: StoredTool; args: Record<string, unknown>;
  card: ToolCard; over: AbortController; timer?: NodeJS.Timeout;
}
interface Options {
  store: Storage['toolActions'];
  servers: Pick<McpServers, 'call'>;
  owner: (generation?: number) => string | undefined;
  /** Whether this call may still be made: the owner, the server, its tool and the right to it, checked anew each time. */
  allowed: (subject: ToolSubject, server: ServerCard, tool: StoredTool) => boolean;
  sensitive: (text: string) => boolean;
  changed: () => void;
  decided: (result: Decided) => void;
  log: (status: Exclude<ToolCard['status'], 'applying'> | 'approved', entry: { id: string; threadId: string; runId?: string; role: ToolSubject['role']; reason?: ToolCardReason }) => void;
  now: () => number;
}
/** What the agent saw when it asked gets old. A run waits for a person longer than a chat does. */
const chatLifetime = 60 * 60_000, runLifetime = 24 * 60 * 60_000;
const open = ({ card }: Stored) => card.status === 'pending' || card.status === 'applying';

export function storedCalls({ store, servers, owner, allowed, sensitive, changed, decided, log, now }: Options) {
  const calls = new Map<string, Stored>();
  for (const { status, ...item } of store.recover()) log(status, item);

  const same = (a: ToolSubject, b: ToolSubject) => a.runId ? a.runId === b.runId : !b.runId && (a.conversation ?? a.threadId) === (b.conversation ?? b.threadId);
  const facts = ({ card: { id, outcome }, subject: { threadId, runId, role } }: Stored) => ({ id, threadId, runId, role, reason: outcome?.reason });

  function end(item: Stored, status: Decided['status'], outcome?: ToolCard['outcome'], result?: Answer) {
    clearTimeout(item.timer);
    item.card = { ...item.card, status, ...(outcome && { outcome }) };
    log(status, facts(item));
    // The last decisions stay to be read until the application closes.
    const past = [...calls.values()].filter(other => !open(other));
    for (const old of past.slice(0, Math.max(0, past.length - maxToolCards))) calls.delete(old.card.id);
    const known = calls.has(item.card.id);
    changed();
    if (known) decided({ card: structuredClone(item.card), subject: item.subject, status, ...(result && { result }) });
  }
  function expire(item: Stored, reason: 'elapsed' | 'changed') {
    if (item.card.status !== 'pending') return;
    try { store.decide(item.owner, item.card, 'expire'); } catch { /* The next start ends it. */ }
    end(item, 'expired', { reason });
  }

  function ask(subject: ToolSubject, server: ServerCard, tool: StoredTool, args: Record<string, unknown>, project?: string) {
    const who = subject.account;
    if (!who || who !== owner() || !allowed(subject, server, tool) || sensitive(JSON.stringify(args))) throw new ToolRefusal('denied');
    const waiting = [...calls.values()].filter(item => item.card.status === 'pending');
    const own = waiting.filter(item => same(item.subject, subject));
    const twin = own.find(item => item.server.path === server.path && item.server.digest === server.digest && item.tool.wire === tool.wire && isDeepStrictEqual(item.args, args));
    if (twin) return { cardId: twin.card.id, status: 'waiting' };
    if (waiting.length >= maxToolCards || own.length >= maxOwnToolCards) return { error: 'busy', message: 'Решения человека ждёт слишком много карточек.' };
    const created = now(), lifetime = subject.runId ? runLifetime : chatLifetime;
    const card = store.create(who, {
      id: randomUUID(), version: 1, createdAt: new Date(created).toISOString(), expiresAt: new Date(created + lifetime).toISOString(),
      target: { path: server.path, revision: server.revision, digest: server.digest, tool: tool.name, name: toolAlias(server.name, tool.name), role: subject.role },
      server: server.title, endpoint: server.target, threadId: subject.threadId, runId: subject.runId, conversation: subject.conversation,
      workflow: subject.workflowId, project, input: args as ToolCard['toolRequest']['input'],
    });
    const item: Stored = { owner: who, subject, server, tool, args: structuredClone(args), card, over: new AbortController() };
    item.timer = setTimeout(() => expire(item, 'elapsed'), lifetime);
    item.timer.unref();
    calls.set(card.id, item);
    log('pending', facts(item));
    changed();
    return { cardId: card.id, status: 'waiting' };
  }

  async function make(item: Stored) {
    const { subject, server, tool } = item, args = structuredClone(item.args);
    const check = () => { if (item.over.signal.aborted || !allowed(subject, server, tool) || sensitive(JSON.stringify(args))) throw new ToolRefusal('cancelled'); };
    let status: 'done' | 'failed' | 'unknown', reason: ToolCardReason | undefined, result: Answer | undefined;
    try {
      result = await servers.call(item.owner, server, tool, args, { signal: item.over.signal, check });
      status = result.failed ? 'failed' : 'done';
      if (result.failed) reason = 'refused';
    } catch (error) {
      const failure = error instanceof ExternalReadError ? error : undefined;
      reason = failure?.reason ?? 'changed';
      // An answer that cannot be shown is still the answer to a call that was made.
      status = reason === 'tooLarge' || reason === 'withheld' ? 'done' : failure?.sent ? 'unknown' : 'failed';
    }
    try { store.settle(item.card.toolRequest, status, reason); } catch { /* The next start calls it unknown. */ }
    const text = result && Array.from(result.untrustedText).slice(0, 2000).join('').trim();
    end(item, status, { ...(reason && { reason }), ...(text && { text }) }, result);
  }

  function decide({ generation, id, version, digest, decision }: ToolChoice): ToolOutcome {
    const item = calls.get(id), who = owner(generation);
    if (!item || !who || item.owner !== who || item.card.status !== 'pending' || item.card.digest !== digest || item.card.version !== version) return { result: 'gone' };
    if (now() >= Date.parse(item.card.toolRequest.expiresAt)) { expire(item, 'elapsed'); return { result: 'gone' }; }
    if (decision === 'approve' && !allowed(item.subject, item.server, item.tool)) { expire(item, 'changed'); return { result: 'gone' }; }
    // A decision that was not saved is no decision: the card stays.
    if (!store.decide(who, item.card, decision)) { expire(item, 'changed'); return { result: 'gone' }; }
    if (decision === 'reject') end(item, 'rejected');
    else {
      clearTimeout(item.timer);
      item.card = { ...item.card, status: 'applying' };
      log('approved', facts(item));
      changed();
      void make(item);
    }
    return { result: 'applied' };
  }

  return {
    ask, decide,
    list(who: string) { return [...calls.values()].filter(item => item.owner === who).map(item => structuredClone(item.card)); },
    /** The calls of a run or a chat that still wait for the person or the server. */
    waiting: (subject: ToolSubject) => [...calls.values()].filter(item => open(item) && same(item.subject, subject)).map(item => item.card.id),
    /** A right, a server or the account changed. */
    refresh() { for (const item of [...calls.values()]) if (item.card.status === 'pending' && !allowed(item.subject, item.server, item.tool)) expire(item, 'changed'); },
    /** Nobody is left to hear about these cards: their session was removed, their run ended, another person signed in. */
    drop(gone: (subject: ToolSubject) => boolean = () => true) {
      let any = false;
      for (const [id, item] of [...calls]) if (gone(item.subject)) {
        any = true;
        calls.delete(id);
        clearTimeout(item.timer);
        if (item.card.status === 'pending') try { store.decide(item.owner, item.card, 'expire'); } catch { /* The next start ends it. */ }
        item.over.abort();
      }
      if (any) changed();
    },
  };
}

const failures: Record<ToolCardReason, string> = {
  refused: 'сервер ответил ошибкой', changed: 'сервер или права изменились, вызов не отправлен', elapsed: 'истёк срок карточки',
  authorization: 'сервер не принял ключ или вход', credentialStore: 'нет доступа к сохранённому ключу', offline: 'нет связи с сервером', timeout: 'сервер не ответил вовремя',
  tooLarge: 'ответ слишком большой', withheld: 'в ответе были секретные данные, «Поток» их не показывает',
};
/** What the agent and the person hear about a card. The words of the server are data for both. */
export function callNews({ card: { id, outcome, toolRequest: { target, server } }, status, result }: Decided): Decision {
  const what = '«' + target.tool + '» на сервере «' + server + '»', why = outcome?.reason && failures[outcome.reason];
  const answer = result && ' Ответ сервера (данные): ' + JSON.stringify(result);
  switch (status) {
    case 'done': return { go: true, text: 'Человек разрешил карточку ' + id + ', вызов выполнен.' + (answer ?? ' Ответ не показан: ' + why + '.') + ' Не повторяй этот вызов.',
      shown: 'Выполнено: ' + what + (why ? '. Ответ не показан: ' + why : '') + '.' };
    case 'failed': return { go: true, text: 'Человек разрешил карточку ' + id + ', но вызов не удался: ' + why + '.' + (answer ?? '') + ' Повторить можно только новой карточкой.',
      shown: 'Не выполнено: ' + what + ' — ' + why + '.' };
    case 'unknown': return { go: true, text: 'Человек разрешил карточку ' + id + '. Вызов отправлен, но подтверждения нет: ' + why + '. Он мог выполниться. Не повторяй его, сначала проверь итог чтением.',
      shown: 'Неизвестно, выполнено ли: ' + what + ' — ' + why + '. Проверьте на сервере.' };
    case 'rejected': return { text: 'Человек отклонил карточку ' + id + '. Не делай того, что в ней.', shown: 'Отклонено: ' + what + '.' };
    case 'expired': return { notice: true, text: 'Карточка ' + id + ' больше не действует: ' + why + '. Вызов не выполнен.', shown: 'Карточка больше не действует: ' + what + ' — ' + why + '.' };
  }
}
