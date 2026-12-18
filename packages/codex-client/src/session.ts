import { realpathSync } from 'node:fs';
import type { Notification } from './protocol.js';
import { RpcClient, CodexError, type Transport } from './rpc.js';

export type Login = 'apiKey' | 'chatgpt' | null;
export interface Account { method: Login; pending: boolean; reset?: boolean }
export interface SessionOptions {
  cwd: string;
  home: string;
  version: string;
  onAccount?: (status: Account) => void;
  onExit?: () => void;
  turnTimeout?: number;
  smoke?: boolean;
}
type ActiveTurn = {
  id?: string;
  cancel: boolean;
  answer?: string;
  early: Notification[];
  finish(error?: CodexError): void;
};

export class CodexSession {
  private readonly rpc: RpcClient;
  private loginId?: string;
  private threads = new Map<string, string>();
  private active = new Map<string, ActiveTurn>();
  private starting = new Map<string, AbortController>();
  private owner?: string;

  constructor(transport: Transport, private readonly options: SessionOptions) {
    this.rpc = new RpcClient(transport, message => this.notify(message), () => {
      this.invalidate();
      this.options.onExit?.();
    });
  }

  async initialize() {
    const result = await this.rpc.initialize();
    if (realpathSync(result.codexHome) !== realpathSync(this.options.home) ||
        !result.userAgent.startsWith('flow/' + this.options.version + ' ')) {
      await this.close();
      throw new CodexError('offline');
    }
  }

  async account(): Promise<Account> {
    const { account, userId } = await this.rpc.call('account/read', { refreshToken: false });
    const method = account?.type;
    const owner = method ? method + ':' + (userId ?? '') : undefined;
    const reset = !!this.owner && owner !== this.owner;
    if (reset) this.invalidate();
    this.owner = owner;
    if (method === 'apiKey' || method === 'chatgpt') {
      this.loginId = undefined;
      return { method, pending: false, ...(reset ? { reset } : {}) };
    }
    return { method: null, pending: !!this.loginId };
  }

  async login(apiKey?: string) {
    if (this.loginId) return;
    const response = await this.rpc.call('account/login/start',
      apiKey ? { type: 'apiKey', apiKey } : { type: 'chatgpt' });
    if (response.type === 'chatgpt') {
      this.loginId = response.loginId;
      return response.authUrl;
    }
  }

  async logout() {
    if (this.loginId) {
      await this.rpc.call('account/login/cancel', { loginId: this.loginId });
      this.loginId = undefined;
    } else {
      if (this.active.size || this.starting.size) throw new CodexError('busy');
      await this.rpc.call('account/logout', {});
    }
    this.invalidate();
  }

  async send(local: string, text: string): Promise<string> {
    if (this.starting.has(local) || this.active.has(this.threads.get(local) ?? '')) throw new CodexError('busy');
    const starting = new AbortController();
    this.starting.set(local, starting);
    function checkCancelled() {
      if (starting.signal.aborted) throw new CodexError('interrupted');
    }
    try {
      if (!(await this.account()).method) throw new CodexError('unauthorized');
      checkCancelled();
      let thread = this.threads.get(local);
      if (!thread) {
        const response = await this.rpc.call('thread/start', {
          cwd: this.options.cwd, sandbox: 'read-only', approvalPolicy: 'never',
          ephemeral: !!this.options.smoke,
          config: {
            'web_search': 'disabled', 'features.apps': false, 'features.shell_tool': false,
            'features.unified_exec': false,
            ...(this.options.smoke ? {
              'features.memories': false, 'memories.use_memories': false, 'memories.generate_memories': false,
              'features.computer_use': false, 'features.plugins': false, 'features.hooks': false,
            } : {}),
          },
        });
        checkCancelled();
        if (realpathSync(response.cwd) !== realpathSync(this.options.cwd) ||
            (this.options.smoke && response.instructionSources.length !== 0)) throw new CodexError('failed');
        thread = response.thread.id;
        this.threads.set(local, thread);
      }
      return this.runTurn(thread, text);
    } finally {
      this.starting.delete(local);
    }
  }

  private runTurn(threadId: string, text: string) {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.active.get(threadId);
        if (!current) return;
        if (current.id) void this.interrupt(threadId, current.id).catch(() => {});
        current.finish(new CodexError('timeout'));
      }, this.options.turnTimeout ?? 120_000);
      const active: ActiveTurn = {
        cancel: false, early: [],
        finish: error => {
          if (this.active.get(threadId) !== active) return;
          clearTimeout(timer);
          this.active.delete(threadId);
          if (error) reject(error);
          else if (active.answer?.trim()) resolve(active.answer);
          else reject(new CodexError('failed'));
        },
      };
      this.active.set(threadId, active);
      void this.rpc.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] })
        .then(({ turn }) => {
          if (this.active.get(threadId) !== active) return;
          active.id = turn.id;
          for (const message of active.early.splice(0)) this.notify(message);
          if (active.cancel && this.active.has(threadId)) return this.interrupt(threadId, turn.id);
        })
        .catch(error => active.finish(error instanceof CodexError ? error : new CodexError('failed')));
    });
  }

  async cancel(local: string) {
    this.starting.get(local)?.abort();
    const threadId = this.threads.get(local);
    if (!threadId) return;
    const current = this.active.get(threadId);
    if (!current) return;
    current.cancel = true;
    if (current.id) await this.interrupt(threadId, current.id);
  }

  private async interrupt(threadId: string, turnId: string) {
    await this.rpc.call('turn/interrupt', { threadId, turnId }, 5000);
  }

  private notify(message: Notification) {
    if (message.method === 'account/login/completed' || message.method === 'account/updated') {
      if (message.method === 'account/login/completed') {
        if (message.params.loginId && message.params.loginId !== this.loginId) return;
        this.loginId = undefined;
      }
      void this.account().then(status => this.options.onAccount?.(status)).catch(() => {});
      return;
    }
    const turn = this.active.get(message.params.threadId);
    if (!turn) return;
    if (!turn.id) {
      if (turn.early.length < 64) turn.early.push(message);
      return;
    }
    if (message.method === 'item/completed') {
      const { item, turnId } = message.params;
      if (turn.id === turnId && item.phase !== 'commentary') turn.answer = item.text;
    } else if (turn.id === message.params.turn.id) {
      const status = message.params.turn.status;
      if (status === 'completed') turn.finish();
      else turn.finish(new CodexError(status === 'interrupted' ? 'interrupted' : 'failed'));
    }
  }

  private invalidate() {
    for (const pending of this.starting.values()) pending.abort();
    this.threads.clear();
    this.loginId = undefined;
    for (const turn of this.active.values()) turn.finish(new CodexError('offline'));
  }

  async close() {
    this.invalidate();
    await this.rpc.close();
  }
}
