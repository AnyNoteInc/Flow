import type { SessionLogger } from '@flow/logging';
import { TeamCursorChanged, type Storage } from '@flow/db';
import { teamDecision, teamInboxItem, teamInboxPage, type TeamDecision, type TeamInboxItem } from '@flow/shared';

export type TeamInboxFailure = 'unauthorized' | 'unreachable' | 'stale' | 'unknown';
/**
 * Requests to one team server. S5-09 sends them through the connectors process with the
 * device token from the keychain; the core only sees parsed answers or a failure reason.
 */
export interface TeamInboxTransport {
  page(after: number, waitSeconds: number): Promise<unknown | { failure: TeamInboxFailure }>;
  decide(decision: TeamDecision): Promise<unknown | { failure: TeamInboxFailure }>;
}
export interface TeamInboxTarget { server: string; transport: TeamInboxTransport }
interface Options {
  db: Pick<Storage, 'teamCards'>;
  /** The team server of this profile, or none in Solo mode. */
  target: () => Promise<TeamInboxTarget | undefined>;
  logs: Pick<SessionLogger, 'log'>;
  /** A card appeared or changed; called once per stored change. */
  notify: (item: TeamInboxItem) => void;
  status?: (online: boolean) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export type TeamDecisionResult = { ok: true; item: TeamInboxItem } | { ok: false; reason: TeamInboxFailure };

const longPoll = 25;
const minimumCycle = 1_000;
const failure = (value: unknown): TeamInboxFailure | undefined =>
  typeof value === 'object' && value !== null && 'failure' in value ? (value as { failure: TeamInboxFailure }).failure : undefined;
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Team cards in the desktop core (S5-08). The server keeps every card and its decision; the
 * desktop follows one cursor and commits each page together with it, so a card created
 * while the desktop was closed shows up once after it opens, and never twice.
 */
export function teamInbox(options: Options) {
  const wait = options.wait ?? pause;
  const cards = options.db.teamCards;
  let controller: AbortController | undefined;
  let online: boolean | undefined;
  function report(value: boolean) {
    if (online !== value) { online = value; options.status?.(value); }
  }

  async function loop(signal: AbortSignal) {
    let delay = 2_000;
    const backoff = async (max = 60_000) => { await wait(delay, signal); delay = Math.min(delay * 2, max); };
    while (!signal.aborted) {
      const target = await options.target().catch(() => undefined);
      if (signal.aborted || !target) return;
      const after = cards.cursor(target.server);
      const started = Date.now();
      const answer = await target.transport.page(after, longPoll).catch(() => ({ failure: 'unreachable' as const }));
      if (signal.aborted) return;
      const reason = failure(answer);
      const page = reason ? undefined : teamInboxPage.safeParse(answer);
      if (!page?.success) {
        report(false);
        options.logs.log('warn', 'team.inbox.pull.failed', 'Сервер команды недоступен. Повторим позже.',
          { source: 'team', data: { reason: reason ?? 'invalid' } });
        await backoff(reason === 'unauthorized' ? 300_000 : 60_000);
        continue;
      }
      report(true);
      delay = 2_000;
      let changed: TeamInboxItem[];
      try { changed = cards.accept(target.server, after, page.data); } catch (error) {
        // Another loop moved the cursor first: read it again. A bad page never becomes good.
        if (error instanceof TeamCursorChanged) continue;
        options.logs.log('warn', 'team.inbox.page.rejected', 'Карточки сервера команды отклонены проверкой', { source: 'team' });
        await backoff();
        continue;
      }
      for (const item of changed) options.notify(item);
      if (!page.data.more && !page.data.items.length && Date.now() - started < minimumCycle) await wait(minimumCycle, signal);
    }
  }

  function start() {
    if (controller && !controller.signal.aborted) return;
    const current = new AbortController();
    controller = current;
    void loop(current.signal).catch(() => report(false)).finally(() => { if (controller === current) controller = undefined; });
  }
  function stop() {
    controller?.abort();
    controller = undefined;
  }

  return {
    /**
     * Sends one decision on a card this desktop holds. The local copy must still match the
     * version and digest the person saw; the server checks them again with the owner.
     */
    async decide(input: TeamDecision): Promise<TeamDecisionResult> {
      const command = teamDecision.parse(input);
      const target = await options.target();
      if (!target || target.server !== command.server) return { ok: false, reason: 'unknown' };
      const { id, version, digest, decision } = command.decision;
      const local = cards.get(target.server, id);
      if (!local) return { ok: false, reason: 'unknown' };
      if (local.status !== 'pending' || local.version !== version || local.digest !== digest) return { ok: false, reason: 'stale' };
      const answer = await target.transport.decide(command).catch(() => ({ failure: 'unreachable' as const }));
      const reason = failure(answer);
      const parsed = reason ? undefined : teamInboxItem.safeParse(answer);
      const status = decision === 'approve' ? 'approved' : 'rejected';
      if (!parsed?.success || parsed.data.id !== id || parsed.data.server !== target.server ||
          parsed.data.status !== status || parsed.data.version !== version + 1) {
        const cause = reason ?? 'unreachable';
        options.logs.log('warn', 'team.inbox.decision.failed', 'Решение по карточке команды не принято',
          { source: 'team', data: { card: id, reason: cause } });
        return { ok: false, reason: cause };
      }
      try {
        if (cards.decided(target.server, parsed.data, decision)) options.notify(parsed.data);
      } catch {
        // The decision is on the server; the next page brings the card again.
        options.logs.log('warn', 'team.inbox.decision.unsaved', 'Решение принято сервером, карточка обновится позже', { source: 'team' });
      }
      return { ok: true, item: parsed.data };
    },
    list: async () => {
      const target = await options.target();
      return target ? cards.list(target.server) : [];
    },
    restart() { stop(); online = undefined; start(); },
    start,
    suspend: stop,
    resume: start,
    close: stop,
    running: () => !!controller,
  };
}
