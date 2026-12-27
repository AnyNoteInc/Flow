import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Storage } from '@flow/db';
import { ToolRefusal } from '@flow/mcp';
import type { createScreenLock } from '@flow/screen';
import { computerLooks, computerRisk, confirmToolInputs, maxActionCards, maxComputerCards, protectedApp,
  type ComputerAsk, type ComputerCard, type ComputerChoice, type ComputerOutcome, type ComputerPolicy, type ComputerReview } from '@flow/shared';
import type { Handlers } from './gateway';
import { toolCatalog } from './tool-catalog';

// S8-08: what the agent of the person's chat may do in the programs of this Mac (architecture, «Computer use и браузер»).
// The runtime of Codex asks before every call and names only the program, never the step. So the person decides about a
// program for one answer, and about what cannot be undone on a card with an exact list, which the agent asks for itself.

type Permit = 'look' | 'act' | 'no';
/** What a conversation gets to know about a card of its own, or about a program it cannot enter. */
export interface Decision {
  /** To the agent. It names a card by its number: the words on it are the agent's, or somebody else's. */
  text: string;
  /** To the person, when it differs. */
  shown?: string;
  /** The agent may continue at once. */
  go?: boolean;
  /** Not the person's decision: the core tells what happened. */
  notice?: boolean;
  /** The program of an approved list: open only to the answer that receives this very decision and hands it back to `begin`. */
  app?: string;
  /** An approval is good until then. */
  until?: number;
}
interface Turn {
  conversation: string; owner: string; permits: Map<string, Permit>; asking: Map<string, Promise<void>>;
  over: AbortController; screen?: Promise<boolean>; seen: Set<string>;
  waiting: (screen: boolean) => void; used: () => void;
}
interface Pending { owner: string; card: ComputerCard; timer: NodeJS.Timeout; settle?: (answer: Permit | undefined) => void }
export interface ComputerAccessOptions {
  store: Storage['computer'];
  /** Who is signed in, or was at a generation of the interface. */
  owner: (generation?: number) => string | undefined;
  /** The bundle ids Flow runs under: it never works in itself. */
  own: readonly string[];
  /** The person's switch for work in programs. */
  enabled: () => boolean;
  redact: (text: string, max: number) => string;
  /** One screen: a chat, an interface check and the mail summary take turns. */
  withScreen: ReturnType<typeof createScreenLock>;
  changed: () => void;
  /** Tells the conversation. Returns whether it is open: a closed one hears it when the person opens it. */
  decided: (conversation: string, decision: Decision) => boolean;
  log: (event: 'review' | 'approve' | 'look' | 'reject' | 'expire' | 'refused' | 'acts' | 'looks', data: Record<string, string>) => void;
  now?: () => number;
}

/** An answer waits for its card this long; Codex gives the call half an hour. */
const appLifetime = 15 * 60_000;
/** Nothing waits for a list: the agent has ended its answer. What it saw in the program gets old. */
const actionLifetime = 60 * 60_000;
/** A longer list stays on the card and in the agent's own call. */
const noteLimit = 12_000;
const refusals = {
  off: 'работа в программах выключена в «Расширения → Codex».',
  never: 'вход закрыт правилом «Никогда» в «Расширения → Codex».',
  closed: '«Поток» не пускает агента в эту программу никогда: она управляет доступом, командами или самим агентом.',
  expired: 'на вопрос о доступе никто не ответил, и он больше не действует.',
  busy: 'решения ждёт слишком много карточек, спросить о доступе нельзя.',
};

export function computerAccess({ store, owner, own, enabled, redact, withScreen, changed, decided, log, now = Date.now }: ComputerAccessOptions) {
  const pending = new Map<string, Pending>();
  const turns = new Set<Turn>();
  /** Programs the agent was let into, by conversation: only for these a list of actions means something. */
  const entered = new Map<string, Set<string>>();
  const ours = new Set(own.map(id => id.toLowerCase()));
  store.recover();

  const closed = (app: string) => ours.has(app.toLowerCase()) || !!protectedApp(app) || store.policy(app) === 'deny';

  function take(id: string) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    changed();
    return item;
  }
  function expire(id: string) {
    const item = pending.get(id);
    if (!item) return;
    try { store.decide(item.owner, item.card, 'expire'); } catch { /* Already spent. */ }
    take(id);
    item.settle?.(undefined);
    const { conversation, request } = item.card.computerRequest;
    log('expire', { kind: request.kind });
    if (request.kind === 'action') decided(conversation, { notice: true, text: 'Человек не ответил на карточку ' + id + ', и она больше не действует. Ничего из неё не делай.',
      shown: 'Срок карточки «' + request.title + '» истёк. По ней ничего не сделано.' });
  }
  function put(who: string, conversation: string, request: ComputerReview['request'], settle?: Pending['settle']) {
    const id = randomUUID(), created = now(), lifetime = request.kind === 'app' ? appLifetime : actionLifetime;
    const card = store.create(who, { id, version: 1, conversation, request,
      createdAt: new Date(created).toISOString(), expiresAt: new Date(created + lifetime).toISOString() });
    const timer = setTimeout(() => expire(id), lifetime);
    timer.unref();
    pending.set(id, { owner: who, card, timer, settle });
    log('review', { kind: request.kind });
    changed();
    return id;
  }

  /** One card per program and answer; every call that comes meanwhile waits for the same card. */
  async function question(turn: Turn, { app, name, purpose }: ComputerAsk, wants: 'look' | 'act') {
    // Without a place for a card there is nobody to ask: a refusal for this answer, never another try.
    if (pending.size >= maxComputerCards) { turn.permits.set(app, 'no'); tell(turn, app, 'busy'); return; }
    const answer = await new Promise<Permit | undefined>(resolve => {
      const risk = computerRisk(app);
      const id = put(turn.owner, turn.conversation, { kind: 'app', app, name: redact(name, 100) || app, wants, ...(risk && { risk }),
        ...(purpose && { purpose: redact(purpose, 300) || undefined }) }, resolve);
      const gone = () => expire(id);
      turn.over.signal.addEventListener('abort', gone, { once: true });
    });
    turn.permits.set(app, answer ?? 'no');
    if (!answer && !turn.over.signal.aborted) tell(turn, app, 'expired');
  }
  /** Codex tells the agent only that it was declined. Why, both learn from the chat, once per program and answer. */
  function tell(turn: Turn, app: string, why: keyof typeof refusals) {
    if (turn.seen.has(app + why)) return;
    turn.seen.add(app + why);
    const name = store.rules().find(rule => rule.app === app)?.name;
    decided(turn.conversation, { notice: true, text: 'Программа ' + app + ': ' + refusals[why], shown: '«' + (name ?? app) + '»: ' + refusals[why] });
  }
  /** The screen is this answer's from its first call in a program until it ends. */
  function hold(turn: Turn) {
    return turn.screen ??= new Promise<boolean>(granted => {
      const timer = setTimeout(() => turn.waiting(true), 300);
      void withScreen(turn.over.signal, () => {
        clearTimeout(timer);
        turn.waiting(false);
        granted(true);
        return new Promise<void>(done => turn.over.signal.addEventListener('abort', () => done(), { once: true }));
      }).catch(() => { clearTimeout(timer); granted(false); });
    });
  }

  async function ask(turn: Turn, call: ComputerAsk, over: AbortSignal) {
    const { app } = call, looks = computerLooks(call.call);
    const barred = () => over.aborted || turn.over.signal.aborted || turn.owner !== owner() || !enabled() || closed(app);
    const allowed = () => {
      const permit = turn.permits.get(app);
      return permit === 'act' || looks && permit !== 'no' && (permit === 'look' || store.policy(app) === 'look');
    };
    while (!barred() && !allowed()) {
      const asking = turn.asking.get(app);
      if (asking) await asking;
      // The person has answered in this turn: the agent does not ask twice.
      else if (turn.permits.has(app)) break;
      else {
        const work = question(turn, call, looks ? 'look' : 'act').finally(() => turn.asking.delete(app));
        turn.asking.set(app, work);
        await work;
      }
    }
    if (barred() || !allowed() || !await hold(turn) || barred() || !allowed()) {
      log('refused', { app });
      if (!over.aborted && !turn.over.signal.aborted && turn.owner === owner()) {
        if (!enabled()) tell(turn, app, 'off');
        else if (closed(app)) tell(turn, app, store.policy(app) === 'deny' ? 'never' : 'closed');
      }
      return false;
    }
    const step = (looks ? 'looks' : 'acts') as 'looks' | 'acts';
    if (!turn.seen.has(app + step)) {
      turn.seen.add(app + step);
      store.met(app, redact(call.name, 100) || app);
      if (entered.size >= 200 && !entered.has(turn.conversation)) entered.delete(entered.keys().next().value!);
      entered.set(turn.conversation, (entered.get(turn.conversation) ?? new Set()).add(app));
      log(step, { app });
      turn.used();
    }
    return true;
  }

  /**
   * An answer of the chat begins. `granted` are the programs of the approvals it was given to carry out. `waiting` hears that
   * another task holds the screen; `used` that a program was let in.
   */
  function begin(conversation: string, granted: readonly string[], hooks: Pick<Turn, 'waiting' | 'used'>) {
    const who = owner();
    if (!who) return;
    const turn: Turn = { conversation, owner: who, asking: new Map(), over: new AbortController(), seen: new Set(), ...hooks,
      permits: new Map(granted.map(app => [app, 'act'])) };
    turns.add(turn);
    return {
      ask: (call: ComputerAsk, over: AbortSignal) => ask(turn, call, over),
      end() { turns.delete(turn); turn.over.abort(); },
    };
  }

  const { tools, add } = toolCatalog(confirmToolInputs);
  add('confirm_action', 'Попросить человека подтвердить то, что нельзя отменить в программе или на сайте: удаление, отправку, публикацию. ' +
    'title — что будет сделано, items — точный перечень, app — программа (bundle id). После вызова закончи ответ', ({ title, items, app }, ctx) => {
    ctx.check();
    const { account, conversation } = ctx.subject;
    if (!account || !conversation || account !== owner()) throw new ToolRefusal('denied');
    // Named by the runtime when the agent looked: a list for a program nobody has seen says nothing.
    const name = app && entered.get(conversation)?.has(app) ? store.rules().find(rule => rule.app === app)?.name : undefined;
    if (app && (closed(app) || !enabled())) return { error: 'app', message: 'Эта программа агенту закрыта.' };
    if (app && [...turns].some(turn => turn.conversation === conversation && turn.permits.get(app) === 'no'))
      return { error: 'app', message: 'В этом ответе человек не пустил тебя в эту программу.' };
    if (app && !name) return { error: 'app', message: 'Сначала посмотри, что в программе, затем составь перечень.' };
    const risk = app && computerRisk(app);
    const request: ComputerReview['request'] = { kind: 'action', title: redact(title, 200) || 'Действие', ...(app && { app, name, ...(risk && { risk }) }),
      items: items.map(item => redact(item, 300) || '…') };
    for (const { owner: who, card } of pending.values()) if (who === account && card.computerRequest.conversation === conversation &&
      isDeepStrictEqual(card.computerRequest.request, request)) return { cardId: card.id, status: 'waiting' };
    if (pending.size >= maxComputerCards || [...pending.values()].filter(({ card }) => card.computerRequest.request.kind === 'action' &&
      card.computerRequest.conversation === conversation).length >= maxActionCards) return { error: 'busy', message: 'Решения человека ждёт слишком много карточек.' };
    return { cardId: put(account, conversation, request), status: 'waiting' };
  });

  function decide({ generation, id, version, digest, decision }: ComputerChoice): ComputerOutcome {
    const item = pending.get(id), who = owner(generation);
    if (!item || !who || item.owner !== who || item.card.digest !== digest || item.card.version !== version) return { result: 'gone' };
    const { conversation, request, expiresAt } = item.card.computerRequest;
    if (now() >= Date.parse(expiresAt)) { expire(id); return { result: 'gone' }; }
    if (request.kind === 'action' && decision === 'look') throw new Error('Nothing to look at');
    if (!store.decide(who, item.card, decision)) { take(id); item.settle?.(undefined); return { result: 'gone' }; }
    if (request.kind === 'app') store.met(request.app, request.name);
    take(id);
    log(decision, { kind: request.kind, ...(request.app && { app: request.app }) });
    if (request.kind === 'app') item.settle?.(decision === 'approve' ? 'act' : decision === 'look' ? 'look' : 'no');
    else if (decision === 'reject') decided(conversation, { text: 'Человек отклонил карточку ' + id + '. Не делай того, что в ней.', shown: 'Отклонено: «' + request.title + '».' });
    else {
      const { title, items } = request, list = JSON.stringify({ title, items });
      const open = decided(conversation, { go: true, until: now() + actionLifetime, ...(request.app && { app: request.app }),
        text: 'Человек разрешил карточку ' + id + '. Сделай только то, что в её перечне, и ничего сверх него.' + (list.length > noteLimit ? '' : ' Карточка (данные): ' + list),
        shown: 'Разрешено: «' + title + '».\n' + items.map(line => '- ' + line).join('\n') });
      if (!open) return { result: 'applied', later: true };
    }
    return { result: 'applied' };
  }
  const handlers: Handlers = {
    'inbox.computer': ({ generation }) => {
      const who = owner(generation);
      return who ? [...pending.values()].filter(item => item.owner === who).map(item => structuredClone(item.card)) : [];
    },
    'inbox.decideComputer': decide,
    'computerUse.apps': () => store.rules(),
    'computerUse.setApp': ({ app, policy }: { app: string; policy: ComputerPolicy }) => { store.setPolicy(app, policy); changed(); return null; },
  };
  function drop(id: string, item: Pending) {
    try { store.decide(item.owner, item.card, 'expire'); } catch { /* Already spent. */ }
    take(id);
    item.settle?.(undefined);
  }
  /** Another person signed in, or the application closes: nothing asked before counts any more. */
  function reset() {
    for (const turn of [...turns]) turn.over.abort();
    turns.clear();
    entered.clear();
    for (const [id, item] of [...pending]) drop(id, item);
  }
  /** The person removed the session: nobody is left to hear about its cards. */
  function forget(conversation: string) {
    entered.delete(conversation);
    for (const [id, item] of [...pending]) if (item.card.computerRequest.conversation === conversation) drop(id, item);
  }
  /** How many cards wait for the person who is signed in. */
  const waiting = () => { const who = owner(); return [...pending.values()].filter(item => item.owner === who).length; };
  /** S8-10: an observation may look at a program only where the person asks for no question about it. */
  const looks = (app: string) => enabled() && !closed(app) && store.policy(app) === 'look';
  /** S8-10: the person chose the program for an observation. It joins their list; what the agent may do there stays as it was. */
  function choose(app: string, name: string): ComputerPolicy | 'protected' {
    if (ours.has(app.toLowerCase()) || protectedApp(app)) return 'protected';
    store.met(app, name);
    changed();
    return store.policy(app);
  }
  return { begin, tools, handlers, reset, forget, waiting, looks, choose };
}
export type ComputerAccess = ReturnType<typeof computerAccess>;
