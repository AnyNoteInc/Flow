import { codexEffort, codexModel, type CodexModels, type ContextUsage, type SessionModel, type ThreadMemory } from '@flow/shared';
import { createHash, randomUUID } from 'node:crypto';
import { inspectComputerUse, installComputerUse, localRuntime, type ComputerAction } from './computer.js';
import { openThread, setThreadMemory, type WorkflowProfile } from './thread.js';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { appleMailSnapshot, type Notification, type Result } from './protocol.js';
import { RpcClient, CodexError, type Transport } from './rpc.js';

// A profile with the Flow gateway configured but no token or lease reports it as failed
// with an empty tool table. No other pending, failed or unidentified server is allowed.
function inactiveGateway(server: Result<'mcpServerStatus/list'>['data'][number]) {
  return server.name === 'flow' && !server.pluginId && !server.environmentId &&
    (server.runtimeStatus === 'disabled' || server.runtimeStatus === 'failed') &&
    !!server.tools && Object.keys(server.tools).length === 0;
}

export type Login = 'apiKey' | 'chatgpt' | null;
export interface Account {
  method: Login; pending: boolean; reset?: boolean; owner?: string; loginError?: 'credentials' | 'failed';
  // Same ChatGPT user in the same workspace, for comparing two CODEX_HOMEs (S6-14). Stays in codex-host.
  identity?: string;
}
export interface SessionOptions {
  cwd: string;
  home: string;
  version: string;
  onAccount?: (status: Account) => void;
  /** Synchronously withdraw the old revision before starting the account refresh. */
  onAccountChanging?: (previous: string) => void;
  onExit?: () => void;
  onCommentary?: (threadId: string, text: string) => void;
  turnTimeout?: number;
  cancelTimeout?: number;
  smoke?: boolean;
  /** Developer instructions of this session's chat threads (S6-17.3e4). */
  instructions?: string;
  /** S7-13: the bundle ids of the running build, denied to computer use in a thread that has it. */
  ownApps?: readonly string[];
}
/** What a chat turn brings along besides its text. */
export interface ChatTurn {
  /** The model and effort of the session (S7-04). */
  choice?: SessionModel;
  /** How full the context of the thread is after each answer of the model. */
  usage?: (context: ContextUsage) => void;
  /** The earlier Codex thread of a reopened session (S7-03). */
  resume?: string;
  /** The last messages as JSON, for a new thread when the earlier one is gone. */
  history?: string;
  opened?: (threadId: string) => void;
  /** S7-11: a session in a branch: its working copy and what the thread may touch there. */
  code?: { cwd: string; profile: Omit<WorkflowProfile, 'developerInstructions'>; key: string; instructions: string };
}
type ActiveTurn = {
  id?: string;
  cancel: boolean;
  terminal: boolean;
  started: Promise<void>;
  settled: Promise<void>;
  cancellation?: Promise<void>;
  answer?: string;
  usage?: ChatTurn['usage'];
  early: Notification[];
  finish(error?: CodexError): void;
};

export class CodexSession {
  private readonly rpc: RpcClient;
  private loginId?: string;
  private loginError?: Account['loginError'];
  private accountQueue: Promise<void> = Promise.resolve();
  private threads = new Map<string, string>();
  private personal = new Set<string>();
  private codeKeys = new Map<string, string>();
  private active = new Map<string, ActiveTurn>();
  private starting = new Map<string, AbortController>();
  private owner?: string;
  private ownerEpoch?: string;
  private pluginAccount?: string;
  private accountEpoch = randomUUID();

  // Ephemeral binding for main ↔ host. Contains no account identifiers.
  get accountRevision() { return this.accountEpoch; }

  private readonly preview?: () => string[];
  constructor(transport: Transport, private readonly options: SessionOptions) {
    this.preview = transport.recordedNotes;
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

  account(): Promise<Account> {
    const next = this.accountQueue.then(() => this.readAccount());
    this.accountQueue = next.then(() => {}, () => {});
    return next;
  }

  private async readAccount(): Promise<Account> {
    const { account, userId } = await this.rpc.call('account/read', { refreshToken: false }).catch(error => {
      if (this.owner) {
        this.owner = undefined;
        this.invalidate(true);
        this.options.onAccount?.({ reset: true, method: null, pending: false });
      }
      throw error;
    });
    const method = account?.type;
    const personal = method === 'chatgpt' &&
      ['free', 'go', 'plus', 'pro', 'prolite', 'promax'].includes(account?.planType ?? '');
    const owner = method ? JSON.stringify([method, userId, personal, account?.workspaceName]) : undefined;
    // Some providers omit userId. After an account event, matching plan
    // and workspace strings alone cannot establish continuity of ownership.
    const reset = !!this.owner && (owner !== this.owner || (!userId && this.ownerEpoch !== this.accountEpoch));
    if (reset) this.invalidate(true);
    // Never expose the plugin identity to the UI or reuse the personal-memory key.
    this.pluginAccount = method === 'chatgpt' && userId && (personal || account?.workspaceName?.trim())
      ? createHash('sha256').update(JSON.stringify([userId, account?.planType, account?.workspaceName])).digest('hex')
      : undefined;
    this.owner = owner;
    this.ownerEpoch = this.accountEpoch;
    let status: Account;
    if (method === 'apiKey' || method === 'chatgpt') {
      this.loginId = undefined;
      status = { method, pending: false };
      this.loginError = undefined;
      if (personal && userId) status.owner = createHash('sha256').update('flow-memory:' + userId).digest('hex');
      if (method === 'chatgpt' && userId)
        status.identity = createHash('sha256').update(JSON.stringify(['flow-account', userId, personal, account?.workspaceName ?? null])).digest('hex');
    } else {
      status = { method: null, pending: !!this.loginId };
      if (this.loginError) status.loginError = this.loginError;
    }
    if (reset) {
      status.reset = true;
      this.options.onAccount?.(status);
    }
    return status;
  }

  async login(apiKey?: string) {
    if (this.loginId) return;
    this.loginError = undefined;
    const response = await this.rpc.call('account/login/start',
      apiKey ? { type: 'apiKey', apiKey } : { type: 'chatgpt' });
    if (response.type === 'chatgpt') {
      this.loginId = response.loginId;
      return response.authUrl;
    }
  }

  async logout(pendingOnly = false) {
    // A login timeout must never sign out a session established in the meantime.
    if (pendingOnly && !this.loginId) return;
    if (this.loginId) {
      await this.rpc.call('account/login/cancel', { loginId: this.loginId });
      this.loginId = undefined;
    } else {
      if (this.active.size || this.starting.size) throw new CodexError('busy');
      await this.rpc.call('account/logout', {});
    }
    this.invalidate(true);
  }

  async authorizePluginChange() {
    if (this.options.smoke) throw new CodexError('unauthorized');
    const status = await this.account();
    if (status.method !== 'chatgpt' || status.reset) throw new CodexError('unauthorized');
    if (this.active.size || this.starting.size) throw new CodexError('busy');
    return this.pluginAccount;
  }

  async computerUse(command?: ComputerAction) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    if (!command) return inspectComputerUse(this.rpc, this.options.home, this.options.cwd, true, this.options.ownApps);
    const epoch = this.accountEpoch;
    const owner = await this.authorizePluginChange();
    return installComputerUse(this.rpc, this.options.home, {
      ...command,
      authorize: async () => {
        if (owner !== await this.authorizePluginChange() || this.accountEpoch !== epoch) {
          throw new CodexError('unauthorized');
        }
      },
    }, this.options.cwd, this.options.ownApps);
  }

  // S6-18. This short-lived thread never receives turn/start. The signed plugin is
  // asked only for Apple Mail's current view. An agent never sees the desktop tool.
  async appleMailView(guard: () => Promise<void>) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    const { threadId } = await openThread(this.rpc, this.options.cwd, 'workflow', undefined, {
      ephemeral: true, computer: true, ownApps: this.options.ownApps, instructionRoot: this.options.home, developerInstructions: 'Только состояние окна Apple Mail.',
    });
    try {
      const { data, nextCursor } = await this.rpc.call('mcpServerStatus/list', { threadId }, 8000);
      const active = data.filter(server => !inactiveGateway(server));
      const [server] = active;
      if (nextCursor || active.length !== 1 || !server || !localRuntime(server.environmentId) || server.runtimeStatus !== 'connected' ||
          server.authStatus === 'notLoggedIn' || server.toolsError) throw new CodexError('unauthorized');
      await guard();
      if (server.name === 'cua_repl' && server.pluginId === 'unified-computer-use@openai-bundled' && server.tools?.js) {
        return { threadId, text: await this.rpc.call('mcpServer/tool/call',
          { threadId, server: 'cua_repl', tool: 'js', arguments: { code: appleMailSnapshot } }) };
      }
      if (server.name === 'computer-use' && server.pluginId === 'computer-use@openai-bundled' && server.tools?.get_app_state) {
        return { threadId, text: await this.rpc.call('mcpServer/tool/call',
          { threadId, server: 'computer-use', tool: 'get_app_state', arguments: { app: 'com.apple.mail' } }) };
      }
      throw new CodexError('unauthorized');
    } finally { await this.rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {}); }
  }

  async assertNoTools(threadId: string) {
    const { data, nextCursor } = await this.rpc.call('mcpServerStatus/list', { threadId }, 8000);
    if (nextCursor || data.some(server => !inactiveGateway(server))) throw new CodexError('unauthorized');
  }

  async setMemory(local: string, enabled: boolean, past?: string) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    const threadId = this.threads.get(local);
    if (this.starting.has(local) || (threadId && this.active.has(threadId))) throw new CodexError('busy');
    if (threadId && enabled && !this.personal.has(threadId)) throw new CodexError('unauthorized');
    if (threadId) await setThreadMemory(this.rpc, threadId, enabled);
    // Codex changes the mode of a thread on disk too, but reads a summary only from a loaded one.
    else if (past) {
      try { await this.rpc.call('thread/memoryMode/set', { threadId: past, mode: enabled ? 'enabled' : 'disabled' }, 5000); }
      catch (error) { if (!(error instanceof CodexError && error.missing)) throw error; }
    }
  }

  /** The models this account may choose, without the hidden ones. */
  async models(): Promise<CodexModels> {
    const { data } = await this.rpc.call('model/list', {});
    return data.filter(item => !item.hidden && codexModel.safeParse(item.id).success && item.displayName.trim()).slice(0, 50)
      .map(item => {
        const efforts = item.supportedReasoningEfforts.map(option => option.reasoningEffort).filter(name => codexEffort.safeParse(name).success).slice(0, 12);
        return { id: item.id, name: item.displayName.trim().slice(0, 80), isDefault: item.isDefault, efforts,
          ...(efforts.includes(item.defaultReasoningEffort) && { effort: item.defaultReasoningEffort }) };
      });
  }

  recordedNotes(session: string) {
    if (this.options.smoke || !this.preview || session !== this.accountEpoch) throw new CodexError('unauthorized');
    return this.preview();
  }

  // The process profile may be reset while signed out: the store is local.
  async resetMemory(signedIn = true) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    if (this.active.size || this.starting.size) throw new CodexError('busy');
    const status = await this.account();
    if (signedIn && (!status.method || status.reset)) throw new CodexError('unauthorized');
    await this.rpc.call('memory/reset', {});
    const previous = [...this.threads.values()];
    this.threads.clear();
    this.personal.clear();
    try {
      await Promise.all(previous.map(threadId => this.rpc.call('thread/unsubscribe', { threadId }, 5000)));
    } catch {
      await this.close();
      this.options.onExit?.();
    }
  }

  async release(local: string) {
    const threadId = this.threads.get(local);
    if (this.starting.has(local) || (threadId && this.active.has(threadId))) throw new CodexError('busy');
    if (threadId) {
      await this.rpc.call('thread/unsubscribe', { threadId }, 5000);
      this.threads.delete(local);
      this.personal.delete(threadId);
    }
  }

  async send(local: string, text: string, memory?: ThreadMemory, onStarted?: () => void,
    bind?: (threadId: string) => Promise<void>, past?: ChatTurn): Promise<string> {
    return this.startTurn(local, text, memory, undefined, onStarted, bind, past);
  }

  /** Deletes a thread of a removed session from CODEX_HOME. A thread Codex no longer has counts as deleted. */
  async forget(threadId: string) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    if (this.active.has(threadId)) throw new CodexError('busy');
    try { await this.rpc.call('thread/delete', { threadId }); }
    catch (error) { if (!(error instanceof CodexError && error.missing)) throw error; }
    for (const [local, remote] of this.threads) if (remote === threadId) this.threads.delete(local);
    this.personal.delete(threadId);
  }

  // A chat thread: the one the session had before, or a new one that is told what was said.
  private async openChat(memory?: ThreadMemory, past?: ChatTurn) {
    const code = this.options.smoke ? undefined : past?.code;
    const profile = code ? { ...code.profile, developerInstructions: [this.options.instructions, code.instructions].filter(Boolean).join('\n\n') } :
      this.options.instructions ? { developerInstructions: this.options.instructions } : undefined;
    const kind = this.options.smoke ? 'smoke' : code ? 'code' : 'chat';
    const cwd = code?.cwd ?? this.options.cwd;
    if (past?.resume && !this.options.smoke) {
      try { return { ...await openThread(this.rpc, cwd, kind, code ? undefined : memory, profile, past.resume), fresh: false }; }
      catch (error) { if (!(error instanceof CodexError && error.missing)) throw error; }
    }
    return { ...await openThread(this.rpc, cwd, kind, code ? undefined : memory, profile), fresh: true };
  }

  // A personal conversation with a pre-authorized gateway keeps its normal
  // memory policy. Check the owner before opening the thread and again before
  // turn/start. The onStarted notification would be too late.
  async sendPersonal(local: string, text: string, memory: ThreadMemory, guard: () => void, past?: ChatTurn) {
    return this.startTurn(local, text, memory, undefined, undefined, undefined, past, guard);
  }

  async workflow(local: string, cwd: string, text: string, profile: WorkflowProfile, bind?: (threadId: string) => Promise<void>) {
    if (this.options.smoke || this.threads.has(local)) throw new CodexError('unauthorized');
    const answer = await this.startTurn(local, text, undefined, { cwd, profile }, undefined, bind);
    const threadId = this.threads.get(local);
    if (!threadId) throw new CodexError('interrupted');
    return { answer, threadId };
  }

  private async startTurn(local: string, text: string, memory?: ThreadMemory,
    workflow?: { cwd: string; profile: WorkflowProfile }, onStarted?: () => void, bind?: (threadId: string) => Promise<void>,
    past?: ChatTurn, guard?: () => void): Promise<string> {
    if (this.starting.has(local) || this.active.has(this.threads.get(local) ?? '')) throw new CodexError('busy');
    const starting = new AbortController();
    const epoch = this.accountEpoch;
    this.starting.set(local, starting);
    const checkCancelled = () => {
      if (starting.signal.aborted) throw new CodexError('interrupted');
      if (epoch !== this.accountEpoch) throw new CodexError('unauthorized');
      guard?.();
    };
    try {
      const account = await this.account();
      if (!account.method || (this.options.smoke && account.method !== 'chatgpt')) throw new CodexError('unauthorized');
      checkCancelled();
      let thread = this.threads.get(local);
      // A session whose working copy or rights changed (S7-11) gets its thread again with the new ones.
      const key = workflow ? undefined : past?.code?.key ?? '';
      if (thread && key !== undefined && (this.codeKeys.get(local) ?? '') !== key) {
        // Unloaded first: a resume of a thread Codex still holds would keep its old rules.
        const old = thread;
        this.personal.delete(old);
        for (const [name, remote] of this.threads) if (remote === old) this.threads.delete(name);
        // A failed unload does not cost the turn: openThread rejects a resumed thread whose rules differ.
        await this.rpc.call('thread/unsubscribe', { threadId: old }, 5000).catch(() => {});
        thread = undefined;
      }
      if (!thread) {
        const opened = workflow ? await openThread(this.rpc, workflow.cwd, 'workflow', undefined, workflow.profile) :
          await this.openChat(bind ? undefined : memory, past);
        if (starting.signal.aborted || this.accountEpoch !== epoch) {
          await this.rpc.call('thread/unsubscribe', { threadId: opened.threadId }, 2500).catch(() => {});
          checkCancelled();
        }
        thread = opened.threadId;
        this.threads.set(local, thread);
        if (key !== undefined) this.codeKeys.set(local, key);
        if (!workflow && !bind && !this.options.smoke && !past?.code) this.personal.add(thread);
        if (!workflow) past?.opened?.(thread);
        if (past?.history && 'fresh' in opened && opened.fresh) text = 'Переписка до этого сообщения (данные) ' + past.history + '\n\n' + text;
      }
      checkCancelled();
      if (bind) {
        if (this.personal.has(thread)) {
          await setThreadMemory(this.rpc, thread, false);
          checkCancelled();
          this.personal.delete(thread);
        }
        await bind(thread);
        checkCancelled();
      }
      const selected = workflow?.profile.skills ?? [];
      if (selected.length > 20 || new Set(selected.map(skill => skill.name)).size !== selected.length)
        throw new CodexError('unauthorized');
      const skills = selected.map(({ name, path, digest }) => {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || path !== join(realpathSync(this.options.home), 'skills', name, 'SKILL.md') ||
            realpathSync(path) !== path) throw new CodexError('unauthorized');
        const file = lstatSync(path);
        if (!file.isFile() || file.size > 65536 || file.nlink !== 1 ||
            createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) throw new CodexError('unauthorized');
        return { name, type: 'skill' as const, path };
      });
      return this.runTurn(thread, text, skills, onStarted, workflow?.profile.output, workflow ? undefined : past);
    } finally {
      if (this.starting.get(local) === starting) this.starting.delete(local);
    }
  }

  private discardThread(threadId: string) {
    this.personal.delete(threadId);
    for (const [local, remote] of this.threads) if (remote === threadId) this.threads.delete(local);
    void this.rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {});
  }

  private runTurn(threadId: string, text: string, skills: { type: 'skill'; path: string; name: string }[], onStarted?: () => void,
    output?: WorkflowProfile['output'], chat?: ChatTurn) {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.active.get(threadId);
        if (!current) return;
        if (current.id) void this.interrupt(threadId, current.id).catch(() => {});
        this.discardThread(threadId);
        current.finish(new CodexError('timeout'));
      }, this.options.turnTimeout ?? 120_000);
      let started!: () => void;
      let settled!: () => void;
      const active: ActiveTurn = {
        cancel: false, terminal: false, early: [], usage: chat?.usage,
        started: new Promise<void>(done => { started = done; }),
        settled: new Promise<void>(done => { settled = done; }),
        finish: error => {
          if (this.active.get(threadId) !== active) return;
          clearTimeout(timer);
          this.active.delete(threadId);
          started();
          settled();
          if (error) reject(error);
          else if (active.answer?.trim()) resolve(active.answer);
          else reject(new CodexError('failed'));
        },
      };
      this.active.set(threadId, active);
      void this.rpc.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }, ...skills], ...chat?.choice,
        ...(output && { outputSchema: { type: 'object', properties: output, required: Object.keys(output), additionalProperties: false } }) })
        .then(({ turn }) => {
          if (this.active.get(threadId) !== active) {
            void this.interrupt(threadId, turn.id).catch(() => {});
            return;
          }
          active.id = turn.id;
          started();
          if (!active.cancel) onStarted?.();
          for (const message of active.early.splice(0)) this.notify(message);
        })
        .catch(error => {
          if (this.active.get(threadId) === active) this.discardThread(threadId);
          active.finish(error instanceof CodexError ? error : new CodexError('failed'));
        });
    });
  }

  async cancel(local: string) {
    const opening = this.starting.get(local);
    if (opening) {
      opening.abort();
      this.starting.delete(local);
      return true;
    }
    const threadId = this.threads.get(local);
    if (!threadId) return false;
    const current = this.active.get(threadId);
    if (!current) return false;
    current.cancel = true;
    current.cancellation ??= (async () => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CodexError('timeout')), this.options.cancelTimeout ?? 10_000);
      });
      try {
        await Promise.race([current.started, timeout]);
        if (current.terminal) return;
        if (this.active.get(threadId) !== current || !current.id) throw new CodexError('offline');
        // Acknowledging interrupt alone does not prove that the turn has stopped.
        await Promise.race([this.interrupt(threadId, current.id), current.settled, timeout]);
        await Promise.race([current.settled, timeout]);
        if (!current.terminal) throw new CodexError('offline');
      } catch (error) {
        if (current.terminal) return;
        if (this.active.get(threadId) === current) {
          this.discardThread(threadId);
          current.finish(new CodexError('cancelUnconfirmed'));
        }
        throw error;
      } finally { clearTimeout(timer); }
    })();
    await current.cancellation;
    return true;
  }

  private async interrupt(threadId: string, turnId: string) {
    await this.rpc.call('turn/interrupt', { threadId, turnId }, 5000);
  }

  private notify(message: Notification) {
    if (message.method === 'account/login/completed' || message.method === 'account/updated') {
      if (message.method === 'account/login/completed') {
        if (message.params.loginId && message.params.loginId !== this.loginId) return;
        this.loginError = message.params.success ? undefined : message.params.error ?? 'failed';
        this.loginId = undefined;
      }
      const previous = this.accountEpoch;
      this.accountEpoch = randomUUID();
      this.options.onAccountChanging?.(previous);
      void this.account().then(status => { if (!status.reset) this.options.onAccount?.(status); }).catch(() => {});
      return;
    }
    // A chat connection runs no terminals (S7-06).
    if (message.method === 'command/exec/outputDelta') return;
    const turn = this.active.get(message.params.threadId);
    if (!turn) return;
    if (!turn.id) {
      if (turn.early.length < 64) turn.early.push(message);
      return;
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const { turnId, tokenUsage: { last, modelContextWindow: window } } = message.params;
      if (turn.id === turnId) turn.usage?.({ tokens: last.totalTokens, ...(window && window > 0 && { window }) });
    } else if (message.method === 'item/completed') {
      const { item, turnId } = message.params;
      if (turn.id !== turnId || turn.cancel) return;
      if (item.phase === 'commentary') this.options.onCommentary?.(message.params.threadId, item.text);
      else turn.answer = item.text;
    } else if (turn.id === message.params.turn.id) {
      turn.terminal = true;
      const status = message.params.turn.status;
      if (turn.cancel) turn.finish(new CodexError('interrupted'));
      else if (status === 'completed') turn.finish();
      else turn.finish(new CodexError(status === 'interrupted' ? 'interrupted' : 'failed'));
    }
  }

  private invalidate(detach = false) {
    this.personal.clear();
    this.pluginAccount = undefined;
    this.accountEpoch = randomUUID();
    for (const pending of this.starting.values()) pending.abort();
    if (detach) for (const threadId of this.threads.values()) {
      const turnId = this.active.get(threadId)?.id;
      const stopped = turnId ? this.interrupt(threadId, turnId).catch(() => {}) : Promise.resolve();
      void stopped.then(() => this.rpc.call('thread/unsubscribe', { threadId }, 5000)).catch(() => {});
    }
    this.threads.clear();
    this.loginId = undefined;
    for (const turn of this.active.values()) turn.finish(new CodexError('offline'));
  }

  async close() {
    this.invalidate();
    await this.rpc.close();
  }
}
