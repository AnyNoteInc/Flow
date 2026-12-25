import { z } from 'zod';
import { notification, protocol, type Method, type Notification, type Params, type Result } from './protocol.js';

export interface Transport {
  recordedNotes?: () => string[];
  /** The app-server process, where there is one (S7-06). */
  pid?: number;
  start(receive: (message: unknown) => void, closed: () => void): void;
  send(message: object): void;
  close(): Promise<void>;
}

export class CodexError extends Error {
  /** `missing`: this thread cannot go on, because Codex no longer has it or it remembers what it must not. */
  constructor(readonly code: 'offline' | 'failed' | 'unauthorized' | 'busy' | 'interrupted' | 'cancelUnconfirmed' | 'timeout',
    readonly missing = false) {
    super(code);
  }
}

type Pending = { complete: (value: unknown) => void; fail: (error: CodexError) => void };
const envelope = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(), result: z.unknown().optional(), error: z.unknown().optional(),
});

// Codex 0.179.0 answers this for a thread that is not on disk; the text itself never leaves this file.
const absent = z.object({ message: z.string().startsWith('no rollout found') });

export class RpcClient {
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private stopped = false;
  constructor(
    private readonly transport: Transport,
    private readonly notify: (message: Notification) => void,
    private readonly disconnected: () => void,
  ) {
    transport.start(message => this.receive(message), () => this.stop(true));
  }

  async initialize() {
    const response = await this.call('initialize', {
      clientInfo: { name: 'flow', title: 'Поток', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.transport.send({ method: 'initialized' });
    return response;
  }

  call<M extends Method>(method: M, input: Params<M>, timeoutMs = 30_000): Promise<Result<M>> {
    if (this.stopped) return Promise.reject(new CodexError('offline'));
    const params = protocol[method].input.safeParse(input);
    if (!params.success) return Promise.reject(new CodexError('failed'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexError('timeout'));
      }, timeoutMs);
      this.pending.set(id, {
        complete: value => {
          clearTimeout(timer);
          const parsed = protocol[method].output.safeParse(value);
          if (parsed.success) resolve(parsed.data as Result<M>);
          else reject(new CodexError('failed'));
        },
        fail: error => { clearTimeout(timer); reject(error); },
      });
      try {
        this.transport.send(method === 'config/mcpServer/reload' ? { method, id } : { method, id, params: params.data });
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CodexError('offline'));
      }
    });
  }

  private receive(message: unknown) {
    if (this.stopped) return;
    const decoded = envelope.safeParse(message);
    if (!decoded.success) return;
    const { id, method, result, error } = decoded.data;
    if (id !== undefined && method) {
      // This phase has no approval UI. Refuse every server-initiated tool request.
      try {
        this.transport.send({ id, error: { code: -32601, message: 'Request not enabled' } });
      } catch { this.stop(true); }
    } else if (typeof id === 'number') {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (error !== undefined || result === undefined) request.fail(new CodexError('failed', absent.safeParse(error).success));
      else request.complete(result);
    } else if (method) {
      const event = notification.safeParse(message);
      if (event.success) this.notify(event.data);
    }
  }

  private stop(unexpected: boolean) {
    if (this.stopped) return;
    this.stopped = true;
    for (const request of this.pending.values()) request.fail(new CodexError('offline'));
    this.pending.clear();
    if (unexpected) this.disconnected();
  }

  async close() {
    this.stop(false);
    await this.transport.close();
  }
}
