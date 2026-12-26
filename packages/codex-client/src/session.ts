import { codexEffort, codexModel, computerAsk, computerServerName, type ChatStep, type CodexModels, type ComputerAsk, type ContextUsage, type SessionModel, type ThreadMemory } from '@flow/shared';
import { createHash, randomUUID } from 'node:crypto';
import { openThread, ownRuntime, setThreadMemory, type FileProfile, type WorkflowProfile } from './thread.js';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appleMailSnapshot, type ComputerPrompt, type Notification, type Result } from './protocol.js';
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
  /** The owner has no personal plan: the notes of «Поток» are theirs all the same, Codex's own memory stays off (S8-09). */
  managed?: true;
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
  /** S8-07: a turn that shows no sign of life for this long is over. The time a person takes to decide does not count. */
  idleTimeout?: number;
  cancelTimeout?: number;
  smoke?: boolean;
  /** Developer instructions of this session's chat threads (S6-17.3e4). */
  instructions?: string;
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
  /** S8-07: the chat keeps its memory although it has tools. Only for a recording: live chats go through `sendPersonal`. */
  remembers?: boolean;
  /** S8-08: Computer Use in this chat, with the files its thread may read. */
  desktop?: FileProfile;
  /** The thread is open, but its Computer Use did not start: the chat goes on without it. */
  computerLost?: () => void;
  /** May Computer Use make this call in an app. The signal aborts when the turn is over: nobody waits for the answer then. */
  ask?: (ask: ComputerAsk, over: AbortSignal) => Promise<boolean>;
  /** S8-07: the message the agent is writing, whole so far, and the tool it is using; null when it is done with it. */
  progress?: (change: { text: string } | { step: ChatStep | null }) => void;
}
type ActiveTurn = {
  id?: string;
  cancel: boolean;
  terminal: boolean;
  started: Promise<void>;
  settled: Promise<void>;
  cancellation?: Promise<void>;
  answer?: string;
  chat?: ChatTurn;
  early: Notification[];
  /** Tools that work now, in the order they began. */
  steps: Map<string, ChatStep>;
  writing?: { id: string; text: string };
  over: AbortController;
  /** The agent was let into an app: the runtime is told when the turn is over. */
  acted: boolean;
  /** A sign of life, or a question to the person that begins (1) or ends (-1). */
  touch(waiting?: 1 | -1): void;
  finish(error?: CodexError): void;
};
/** What the screen shows of a tool call: names of a sane length, and what the agent calls it. */
function stepOf({ server, tool, arguments: { title } }: { server: string; tool: string; arguments: { title?: string } }): ChatStep {
  const purpose = computerAsk.shape.purpose.safeParse(title);
  const shown = purpose.success && purpose.data ? purpose.data.slice(0, 200).trim() : '';
  return { server: server.slice(0, 100), tool: tool.slice(0, 100), ...(shown && { title: shown }) };
}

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
  /** S6-18: the thread that reads the window of Apple Mail. It has no turn, so its questions are answered here. */
  private mailThread?: string;
  private accountEpoch = randomUUID();

  // Ephemeral binding for main ↔ host. Contains no account identifiers.
  get accountRevision() { return this.accountEpoch; }

  private readonly preview?: () => string[];
  constructor(transport: Transport, private readonly options: SessionOptions) {
    this.preview = transport.recordedNotes;
    this.rpc = new RpcClient(transport, message => this.notify(message), () => {
      this.invalidate();
      this.options.onExit?.();
    }, prompt => this.decide(prompt), threadId => this.active.get(threadId)?.touch());
  }

  /** S8-08: Computer Use asks before each call in an app. Only the turn that is running now may be asked about. */
  private async decide({ threadId, turnId, ask }: ComputerPrompt) {
    if (threadId === this.mailThread) return ask.app === 'com.apple.mail' && ask.call === 'get_app_state';
    const turn = this.active.get(threadId);
    if (!turn?.id || !turn.chat?.ask || !turn.chat.desktop || turn.cancel || turn.terminal || (turnId && turnId !== turn.id)) return false;
    const purpose = [...turn.steps.values()].findLast(step => step.server === computerServerName)?.title;
    turn.touch(1);
    try {
      const allowed = await turn.chat.ask({ ...ask, ...(purpose && { purpose }) }, turn.over.signal);
      if (!allowed || this.active.get(threadId) !== turn || turn.cancel || turn.terminal) return false;
      turn.acted = true;
      return true;
    } finally { turn.touch(-1); }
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
    this.owner = owner;
    this.ownerEpoch = this.accountEpoch;
    let status: Account;
    if (method === 'apiKey' || method === 'chatgpt') {
      this.loginId = undefined;
      status = { method, pending: false };
      this.loginError = undefined;
      if (method === 'chatgpt' && userId) {
        status.owner = createHash('sha256').update('flow-memory:' + userId).digest('hex');
        if (!personal) status.managed = true;
        status.identity = createHash('sha256').update(JSON.stringify(['flow-account', userId, personal, account?.workspaceName ?? null])).digest('hex');
      }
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

  /** The runtime of a thread once it has started: the list may come earlier, with the tools Codex remembers from the last time. */
  private async runtime(threadId: string) {
    for (const until = Date.now() + 60_000; ; await delay(250)) {
      const { data, nextCursor } = await this.rpc.call('mcpServerStatus/list', { threadId }, 45_000);
      const active = data.filter(server => !inactiveGateway(server));
      const [server] = active;
      if (nextCursor || active.length !== 1 || !server || !ownRuntime(server)) throw new CodexError('unauthorized');
      if (server.runtimeStatus === 'connected' && server.tools?.js && !server.toolsError) return;
      if (server.runtimeStatus === 'failed' || server.runtimeStatus === 'disabled' || server.toolsError || Date.now() > until) throw new CodexError('failed');
    }
  }
  private turnEnded(threadId: string, turnId: string) {
    return this.rpc.call('mcpServer/tool/call', { threadId, server: computerServerName, tool: 'turn_ended',
      arguments: { hook_event_name: 'Stop', session_id: threadId, turn_id: turnId } }, 5000).catch(() => {});
  }

  /** S8-08: does the runtime of Computer Use start under these limits. No turn, no app and no question to macOS. */
  async computerReady(desktop: FileProfile) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    const { threadId } = await openThread(this.rpc, this.options.cwd, 'workflow', undefined, {
      ephemeral: true, desktop, instructionRoot: this.options.home, developerInstructions: 'Только проверка запуска.' });
    try { await this.runtime(threadId); } finally { await this.rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {}); }
  }

  // S6-18. This short-lived thread never receives turn/start. The runtime is asked only
  // for Apple Mail's current view. An agent never sees the desktop tool.
  async appleMailView(desktop: FileProfile, guard: () => Promise<void>) {
    if (this.options.smoke) throw new CodexError('unauthorized');
    const { threadId } = await openThread(this.rpc, this.options.cwd, 'workflow', undefined, {
      ephemeral: true, desktop, instructionRoot: this.options.home, developerInstructions: 'Только состояние окна Apple Mail.',
    });
    try {
      await this.runtime(threadId);
      await guard();
      this.mailThread = threadId;
      return { threadId, text: await this.rpc.call('mcpServer/tool/call',
        { threadId, server: computerServerName, tool: 'js', arguments: { code: appleMailSnapshot } }) };
    } finally {
      const asked = this.mailThread === threadId;
      this.mailThread = undefined;
      if (asked) await this.turnEnded(threadId, randomUUID());
      await this.rpc.call('thread/unsubscribe', { threadId }, 2500).catch(() => {});
    }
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
    const desktop = this.options.smoke || code ? undefined : past?.desktop;
    // Never Computer Use without the rules of Flow for it.
    if (desktop && !this.options.instructions) throw new CodexError('unauthorized');
    const profile = code ? { ...code.profile, developerInstructions: [this.options.instructions, code.instructions].filter(Boolean).join('\n\n') } :
      this.options.instructions ? { developerInstructions: this.options.instructions, ...(desktop && { desktop }) } : undefined;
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
          await this.openChat(bind && !past?.remembers ? undefined : memory, past);
        if (starting.signal.aborted || this.accountEpoch !== epoch) {
          await this.rpc.call('thread/unsubscribe', { threadId: opened.threadId }, 2500).catch(() => {});
          checkCancelled();
        }
        thread = opened.threadId;
        this.threads.set(local, thread);
        if (key !== undefined) this.codeKeys.set(local, key);
        if (!workflow && (!bind || past?.remembers) && !this.options.smoke && !past?.code) this.personal.add(thread);
        if (!workflow) past?.opened?.(thread);
        if (!workflow && 'computer' in opened && !opened.computer) past?.computerLost?.();
        if (past?.history && 'fresh' in opened && opened.fresh) text = 'Переписка до этого сообщения (данные) ' + past.history + '\n\n' + text;
      }
      checkCancelled();
      if (bind) {
        if (this.personal.has(thread) && !past?.remembers) {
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
      const expire = () => {
        if (this.active.get(threadId) !== active) return;
        if (active.id) void this.interrupt(threadId, active.id).catch(() => {});
        this.discardThread(threadId);
        active.finish(new CodexError('timeout'));
      };
      const timer = setTimeout(expire, this.options.turnTimeout ?? 120_000);
      let idle: NodeJS.Timeout | undefined;
      let waiting = 0;
      let started!: () => void;
      let settled!: () => void;
      const active: ActiveTurn = {
        cancel: false, terminal: false, early: [], chat, steps: new Map(), over: new AbortController(), acted: false,
        started: new Promise<void>(done => { started = done; }),
        settled: new Promise<void>(done => { settled = done; }),
        touch: change => {
          waiting += change ?? 0;
          clearTimeout(idle);
          if (this.options.idleTimeout && !waiting && this.active.get(threadId) === active) idle = setTimeout(expire, this.options.idleTimeout);
        },
        finish: error => {
          if (this.active.get(threadId) !== active) return;
          clearTimeout(timer);
          clearTimeout(idle);
          this.active.delete(threadId);
          active.over.abort();
          if (active.acted && active.id) void this.turnEnded(threadId, active.id);
          started();
          settled();
          if (error) reject(error);
          else if (active.answer?.trim()) resolve(active.answer);
          else reject(new CodexError('failed'));
        },
      };
      this.active.set(threadId, active);
      active.touch();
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
    turn.touch();
    const progress = turn.chat?.progress;
    if (message.method === 'thread/tokenUsage/updated') {
      const { turnId, tokenUsage: { last, modelContextWindow: window } } = message.params;
      if (turn.id === turnId) turn.chat?.usage?.({ tokens: last.totalTokens, ...(window && window > 0 && { window }) });
    } else if (message.method === 'item/agentMessage/delta') {
      const { itemId, turnId, delta } = message.params;
      if (turn.id !== turnId || turn.cancel || !progress) return;
      if (turn.writing?.id !== itemId) turn.writing = { id: itemId, text: '' };
      // As much as an answer may hold (hostMessage). A longer one is refused in the end anyway.
      turn.writing.text = (turn.writing.text + delta).slice(0, 256_000);
      progress({ text: turn.writing.text });
    } else if (message.method === 'item/started' || message.method === 'item/completed') {
      const { item, turnId } = message.params;
      if (turn.id !== turnId || turn.cancel) return;
      if (item.type === 'mcpToolCall') {
        if (message.method === 'item/started') turn.steps.set(item.id, stepOf(item));
        else turn.steps.delete(item.id);
        progress?.({ step: [...turn.steps.values()].at(-1) ?? null });
      } else if (item.phase === 'commentary') {
        this.options.onCommentary?.(message.params.threadId, item.text);
        if (item.text) progress?.({ text: item.text.slice(0, 256_000) });
      } else turn.answer = item.text;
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
