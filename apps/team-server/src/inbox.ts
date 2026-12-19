import type { TeamStore } from '@flow/db';
import type { Sealer } from './seal.js';
import type { TeamLogger } from './server.js';

/** A step, a decision and a resume arrive only while the run is young; an agent step never waits a day. */
export const runAgeMs = 86_400_000;
/** About ten minutes of passes: n8n kept the execution waiting but never took the resume. */
const resumeAttempts = 60;
const parallel = 4;
const ended = new Set(['success', 'error', 'crashed', 'canceled']);

/**
 * The team inbox around team.db: desktops wait for new cards on a cursor, and a decided card
 * resumes its n8n execution. The resume runs after the decision is stored, so a lost answer or
 * an n8n restart only delays it: unresumed cards are retried until n8n confirms. A card whose
 * execution can no longer continue expires instead of being retried forever.
 */
export function teamInbox(options: {
  store: TeamStore; sealer: Sealer; origin: string; logger: TeamLogger; transport?: typeof fetch;
  /** The n8n status of an execution, or undefined when n8n does not know it. Throws when n8n is unreachable. */
  execution?: (executionId: string) => Promise<string | undefined>;
  now?: () => number;
}) {
  const { store, sealer, logger } = options;
  const transport = options.transport ?? fetch;
  const now = options.now ?? Date.now;
  const waiters = new Set<() => void>();
  let resuming: Promise<void> | undefined;
  let again = false;

  /** The only resume address the core accepts: n8n's waiting webhook for this very execution. */
  function resumeAddress(url: string, executionId: string) {
    const prefix = options.origin + '/webhook-waiting/' + executionId + '?signature=';
    return url.startsWith(prefix) && /^[a-f0-9]{64}$/.test(url.slice(prefix.length));
  }
  function changed() { for (const wake of [...waiters]) wake(); }
  function expire(id: string, reason: string) {
    const card = store.inbox.expire(id);
    if (!card) return undefined;
    logger.log('warn', 'team.inbox.expired', 'Карточка команды истекла: прогон не может продолжиться', { source: 'team-server',
      data: { card: card.id, run: card.runId, reason } });
    changed();
    return card;
  }

  async function resumeOne(card: { id: string; runId: string; cipher: string }) {
    const run = store.run(card.runId);
    if (!run?.executionId || run.status !== 'started' || now() - run.createdAt > runAgeMs) return void expire(card.id, 'run');
    let url: string;
    try { url = sealer.open(card.cipher, card.runId); } catch {
      logger.log('error', 'team.inbox.resume.sealed', 'Адрес возобновления не открылся', { source: 'team-server', data: { card: card.id } });
      return void expire(card.id, 'sealed');
    }
    if (!resumeAddress(url, run.executionId)) return void expire(card.id, 'address');
    try {
      const response = await transport(url, { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: card.runId }) });
      await response.body?.cancel();
      if (!response.ok) throw new Error(String(response.status));
      store.inbox.resumed(card.id);
      logger.log('info', 'team.inbox.resumed', 'Прогон продолжен после решения', { source: 'team-server', data: { card: card.id, run: card.runId } });
    } catch (error) {
      // n8n may not have parked the execution yet, or may be restarting: the next pass retries.
      logger.log('warn', 'team.inbox.resume.failed', 'Прогон пока не продолжен', { source: 'team-server',
        data: { card: card.id, cause: error instanceof Error && /^\d{3}$/.test(error.message) ? error.message : 'network' } });
      const attempts = store.inbox.resumeFailed(card.id);
      // An ended execution never takes the resume. A running one may have taken it already: its
      // decision step reads the outcome, so it is left alone.
      const status = await options.execution?.(run.executionId).catch(() => 'unreachable');
      if (status === undefined && options.execution) expire(card.id, 'execution');
      else if (status && ended.has(status)) expire(card.id, 'execution');
      else if (attempts >= resumeAttempts && status === 'waiting') expire(card.id, 'attempts');
    }
  }
  async function resumeAll() {
    const cards = store.inbox.unresumed();
    // A slow n8n answer delays at most its own slot, not every decision behind it.
    for (let i = 0; i < cards.length; i += parallel) await Promise.all(cards.slice(i, i + parallel).map(card => resumeOne(card)));
  }

  return {
    resumeAddress,
    changed,
    /**
     * Before a decision is stored: the card's run must still wait in n8n. A card whose run ended
     * or aged out expires and the decision is refused as stale. Undefined means the card is not
     * this user's; 'unavailable' means n8n could not be asked.
     */
    async check(id: string, user: string): Promise<'ok' | 'stale' | 'unavailable' | undefined> {
      const access = store.inbox.access(id, user);
      if (!access) return undefined;
      if (access.status !== 'started' || !access.executionId || now() - access.createdAt > runAgeMs) {
        if (store.inbox.get(id)?.status === 'pending') expire(id, 'run');
        return 'stale';
      }
      if (!options.execution) return 'ok';
      let status: string | undefined;
      try { status = await options.execution(access.executionId); } catch { return 'unavailable'; }
      if (status === 'waiting') return 'ok';
      if (status === undefined || ended.has(status)) {
        if (store.inbox.get(id)?.status === 'pending') expire(id, 'execution');
        return 'stale';
      }
      // new or running: the approval step has not parked the execution yet.
      return 'unavailable';
    },
    startedAfter: () => now() - runAgeMs,
    /** Resolves when a card changes, after the time limit, or when the caller leaves. */
    wait(ms: number, signal: AbortSignal) {
      return new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); waiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, ms);
        waiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    },
    /** One pass at a time; a decision during a pass asks for one more pass. */
    resume() {
      if (resuming) { again = true; return resuming; }
      resuming = (async () => { do { again = false; await resumeAll(); } while (again); })().finally(() => { resuming = undefined; });
      return resuming;
    },
  };
}
export type TeamInboxService = ReturnType<typeof teamInbox>;
