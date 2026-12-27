import { randomUUID } from 'node:crypto';
import { upstreamEvent, upstreamFrame, upstreamReply, type UpstreamAnswer, type UpstreamRequest } from '@flow/shared';
import { ToolRefusal } from './authority.js';

export type UpstreamTurn = {
  signal: AbortSignal;
  /** Runs right before a call leaves; throws when the call may not be made any more. */
  check?: () => void;
  /** Opens the page of a sign-in. */
  browser?: (url: string) => Promise<void>;
};
type Listener = {
  session?: (connection: string, session: string) => void;
  changed?: (connection: string) => void;
};
type Pending = UpstreamTurn & { connection: string;  finish(answer: UpstreamAnswer | Error): void; confirmed?: true };
const most = 64;
/** One server that does not answer may not hold the places of all. */
const share = 16;

/** The core's end of the private channel to the connections of the gateway (S8-06). */
export function upstreamClient(post: (frame: unknown) => void, events: Listener = {}) {
  const pending = new Map<string, Pending>();
  let closed = false;
  const tell = (frame: unknown) => { try { post(upstreamFrame.parse(frame)); return true; } catch { return false; } };

  /** Fails only with a refusal of the core itself. Whatever happened to the server is an answer with a reason. */
  function request(input: UpstreamRequest, turn: UpstreamTurn): Promise<UpstreamAnswer> {
    if (turn.signal.aborted) return Promise.reject(new ToolRefusal('cancelled'));
    if (closed) return Promise.resolve({ type: 'failed', reason: 'gateway' });
    if (pending.size >= most || [...pending.values()].filter(item => item.connection === input.connection).length >= share) return Promise.resolve({ type: 'failed', reason: 'busy' });
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const stop = () => { tell({ type: 'abort', id }); entry.finish(new ToolRefusal('cancelled')); };
      // The gateway keeps the time; this is for a gateway that hangs. A silent connection may take two tries.
      const timer = setTimeout(() => {
        tell({ type: 'abort', id });
        entry.finish({ type: 'failed', reason: 'timeout', ...(entry.confirmed && { dispatched: true }) });
      }, input.timeout * 2 + 5000);
      const entry: Pending = { ...turn, connection: input.connection, finish(answer) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        turn.signal.removeEventListener('abort', stop);
        if (answer instanceof Error) reject(answer);
        else resolve(answer);
      } };
      pending.set(id, entry);
      turn.signal.addEventListener('abort', stop, { once: true });
      if (!tell({ type: 'upstream', id, request: input })) entry.finish({ type: 'failed', reason: 'gateway' });
    });
  }

  function confirm(id: string) {
    const entry = pending.get(id);
    if (!entry || entry.confirmed) return;
    try {
      entry.signal.throwIfAborted();
      entry.check?.();
    } catch (error) {
      tell({ type: 'abort', id });
      entry.finish(error instanceof ToolRefusal ? error : new ToolRefusal('cancelled'));
      return;
    }
    entry.confirmed = true;
    if (!tell({ type: 'confirmed', id })) entry.finish({ type: 'failed', reason: 'gateway' });
  }

  function receive(raw: unknown) {
    const event = upstreamEvent.safeParse(raw).data;
    if (event?.type === 'confirm') confirm(event.id);
    else if (event?.type === 'session') events.session?.(event.connection, event.session);
    else if (event?.type === 'changed') events.changed?.(event.connection);
    else if (event?.type === 'browser') {
      const entry = pending.get(event.id);
      void Promise.resolve().then(() => { if (!entry?.browser) throw new Error('No browser'); return entry.browser(event.url); }).catch(() => {
        tell({ type: 'abort', id: event.id });
        entry?.finish({ type: 'failed', reason: 'browser' });
      });
    } else {
      const reply = upstreamReply.safeParse(raw).data;
      if (!reply) return false;
      const { answer } = reply;
      const entry = pending.get(reply.id);
      // A result nobody allowed is not a result.
      entry?.finish(answer.type === 'result' && !entry.confirmed ? { type: 'failed', reason: 'protocol' } : answer);
    }
    return true;
  }
  return {
    request, receive,
    release: (connection: string) => { if (!closed) tell({ type: 'release', connection }); },
    close() {
      closed = true;
      for (const entry of pending.values()) entry.finish({ type: 'failed', reason: 'gateway', ...(entry.confirmed && { dispatched: true }) });
    },
  };
}
export type UpstreamClient = ReturnType<typeof upstreamClient>;
