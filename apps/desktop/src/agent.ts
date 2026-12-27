import { chatRoutes, type BranchChat, type ChatServices } from './conversations';
import { noteReceipt, type ToolAuthority, type ToolTurn } from '@flow/mcp';
import type { AgentJob } from './summary';
import type { WatchCheck, WorkflowTestTarget, ToolSubject, AssistantRequest, AssistantReply, ComputerMailTask } from '@flow/shared';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, dialog, shell, utilityProcess } from 'electron';
import { createComputerRuntime, prepareCodex, prepareCodexRuns, memoryOwnership, trainingExcerpt, type createConfigService } from '@flow/config';
import type { OpenReplay } from '@flow/screen';
import type { Redactor, SessionLogger } from '@flow/logging';
import { hostMessage, hostRequest, plainText, sampleQuestion, smokePrompt, type HostMessage,
  type AuthStatus, type ChatMessage, type ChatState, type ChatStep, type WorkflowTask, type GraphAgentTask, type InterfaceCheckTask, type McpEndpoint, type DesktopBundle, type SettingsValues, type FlowEvents, type EventChannel } from '@flow/shared';
import { codexBinary, rehearsalCodex } from './codex-binary';
import { computerStatus } from './computer';
import type { ComputerAccess, Decision } from './computer-access';
import { manageMemory, type AgentCommand } from './agent-memory';
import type { Handlers } from './gateway';
import { loginUrl } from './oauth';
import { processCodexMemory } from './process-codex-memory';
import { createTerminals, terminalProfile, testTerminalProfile } from './terminals';
import { ownBundleIds } from './own-bundle';
import type { Vault } from './secrets';

declare const CODEX_VERSION: string;
declare const QA_REPLAY: boolean;
type Pending = (reply: HostMessage) => void;
/** S8-07: an answer of the person's chat with its tools. The host ends it earlier when nothing happens for ten minutes. */
const chatTime = 61 * 60_000;
/** S8-08: one note about a card, and all of them in one message. A decision is never cut: what does not fit goes next. */
const noteLimit = 16_000, notesLimit = 64_000;
const outdated = 'Срок разрешения, которое дал человек, вышел. Ничего по нему не делай. Если это ещё нужно, составь перечень заново.';
/** A message does not wait longer for the check of Computer Use: it goes without it. */
const checkTime = 20_000;
/** The text so far, as the window may show it: the last word may be half of a secret, and so may an unfinished key. */
export function writtenSoFar(text: string, redact: (text: string) => string) {
  const key = text.lastIndexOf('-----BEGIN');
  const open = key >= 0 && !/-----END[^-\n]*-----/.test(text.slice(key));
  return redact((open ? text.slice(0, key) : text).replace(/\S+$/, ''));
}
interface Options {
  home: string;
  config: ReturnType<typeof createConfigService>;
  readMemory: () => SettingsValues;
  endpoint?: McpEndpoint;
  tools?: ToolAuthority;
  conversations?: ChatServices;
  /** S8-12: the working copy of a branch, for the person's terminal in it. */
  branchPlace?: Parameters<typeof createTerminals>[0]['branch'];
  /** S8-08: what the agent may do in programs, and the person's switch for it. */
  programs?: Pick<ComputerAccess, 'begin' | 'reset' | 'forget'>;
  application?: () => boolean;
  /** The person removed a session: its cards in the browser go too. */
  removed?: (conversation: string) => void;
  watchSession?: () => void;
  noteMessage?: () => void;
  audit?: (action: 'memory.processes.login' | 'memory.processes.logout' | 'memory.processes.reset') => void;
  vault: Vault;
  logs: SessionLogger;
  redactor: Redactor;
  publish: <E extends EventChannel>(channel: E, data: FlowEvents[E]) => void;
}

export function startAgent({ home, vault, logs, redactor, publish: deliver, config, readMemory, endpoint, tools, conversations, branchPlace, programs, application, watchSession, noteMessage, audit, removed }: Options) {
  // A session that leaves the chat takes its terminals along (S7-06).
  const publish: Options['publish'] = (channel, data) => {
    deliver(channel, data);
    if (channel === 'chat.changed') late.terminals?.sync();
  };
  // Made below, once the chat routes exist; the chat may change before that.
  const late: { terminals?: ReturnType<typeof createTerminals> } = {};
  const requested = process.env.FLOW_CODEX_MODE;
  const mode = QA_REPLAY ? 'replay' : !app.isPackaged && (requested === 'replay' || requested === 'smoke') ? requested : 'live';
  const smoke = mode === 'smoke';
  let currentOwner: string | undefined;
  let managed = false;
  // Codex's own memory: only with a personal plan (S0-10). The notes of «Поток» need just an owner.
  function canUseMemory(claim = false) {
    if (mode === 'replay') return true;
    if (smoke || !currentOwner || managed) return false;
    try { return memoryOwnership(home, currentOwner, claim); } catch { return false; }
  }
  function effectiveMemory() {
    const settings = readMemory();
    return canUseMemory() ? settings : { ...settings, memoryEnabled: false };
  }
  // S7-13: computer use is denied the running build in both CODEX_HOMEs and in every thread that has it.
  const ownApps = ownBundleIds();
  function rebuild(memory: SettingsValues = effectiveMemory()) {
    if (memory.memoryEnabled && !canUseMemory(true)) throw new Error('Память другого профиля недоступна.');
    const profile = prepareCodex(home, { sources: config, memory, gatewayPort: endpoint?.port, smoke, ownApps });
    // The process CODEX_HOME follows the same instructions, skills and gateway (S6-14).
    if (mode === 'live') prepareCodexRuns(home, { sources: config, memory, gatewayPort: endpoint?.port, ownApps });
    return profile;
  }
  const paths = rebuild();
  const binary = codexBinary();
  const offline: AuthStatus = { available: false, online: false, method: null, mode, version: CODEX_VERSION };
  let account = offline;
  let changingAuth = false;
  let hostSession: string | undefined;
  let generation = 0;
  const chat: ChatState = { threadId: 'main', generation, busy: false, messages: [], memoryEnabled: false, memoryAvailable: false };
  const memory = manageMemory({ smoke, chat, read: effectiveMemory, rebuild, invoke, generation: () => generation,
    thread: () => routes.thread(), remember: () => routes.remember(),
    renewed: () => { leaving = undefined; showed = false; tools?.resetChats(); routes.renew(); chat.generation = ++generation; },
    publish: () => publish('chat.changed', chat), online: () => !changingAuth && account.available && canUseMemory(), busy: () => changingAuth });
  let questionThread: string | undefined;
  // A message that waits for a branch's working copy (S7-11) or for the check of Computer Use, not yet sent to Codex.
  let leaving: { cancelled: boolean } | undefined;
  // S8-08: the open answer's access to programs, and the questions of the runtime that wait for the core.
  let desk: ReturnType<ComputerAccess['begin']>;
  /** This answer was remembered until something from outside came into it. */
  let showed = false;
  const asked = new Map<string, AbortController>();
  // S8-07: what the open answer has written, before anything is hidden in it.
  let written: { text?: string; step?: ChatStep; screen?: boolean } = {};
  // S8-07: what became of the cards since the agent's last answer, by session. Nothing of it outlives the application:
  // neither do the cards. `told`: the chat shows it already.
  const notes = new Map<string, (Decision & { told?: boolean })[]>();
  let notesOwner: string | undefined;
  /** Which turn of the chat runs: a late answer of a stopped one ends nothing. */
  let turnSerial = 0;
  // The host request of the current chat turn: only its thread belongs to the open session.
  let chatTurn: string | undefined;
  let dispatchedQuestion: string | undefined;
  const routes = chatRoutes(home, chat, smoke ? undefined : conversations,
    () => closing || changingAuth || !account.available ? undefined : currentOwner,
    { begin: memory.startChat, containsSecret: text => redactor.containsSecret(text),
      redact: text => redactor.text(text), ready: () => !closing && !changingAuth && account.available,
      forget: async thread => (await invoke({ method: 'forget', thread }, 15_000)).type === 'ok',
      failed: () => logs.log('warn', 'session.forget', 'Codex пока не удалил тред удалённой сессии', { source: 'codex-host' }),
      switched: () => late.terminals?.sync() });
  memory.resetChat();
  const pending = new Map<string, Pending>();
  const terminals = late.terminals = createTerminals({ invoke: (command, timeoutMs) => invoke(command, timeoutMs), copies: identity => routes.copies(identity),
    chat: () => chat, publish, user: generation => owner(generation), branch: branchPlace ?? (async () => undefined),
    // A rehearsal is a test too: it never starts the login shell of whoever runs it.
    profile: run => mode === 'replay' || rehearsalCodex ? testTerminalProfile(home, run) : terminalProfile(undefined, undefined, run) });
  const accepted = new Map<string, WorkflowTestTarget>();
  function acceptedDraft(thread: string, target: WorkflowTestTarget) {
    if (closing || !hostSession || smoke) return;
    if (accepted.size >= 100) accepted.clear();
    accepted.set(thread, target);
  }
  type Scope = Pick<ToolSubject, 'role' | 'workflowId' | 'runId' | 'area' | 'conversation' | 'externalContext' | 'profileSlot'>;
  const contexts = new Map<string, { session: string; scope: Scope; turn: ToolTurn; access?: ReturnType<ToolAuthority['issue']>; verified?: boolean }>();
  function activeSubject(subject: ToolSubject) {
    return !!worker && !closing && !changingAuth && account.available && !smoke &&
      subject.session === hostSession && subject.account === currentOwner;
  }
  const resumes = new Map<string, () => void>();
  let playback: { runId: string; threadId: string; emit: Parameters<OpenReplay>[2]; disconnected: () => void } | undefined;
  let worker: Electron.UtilityProcess | undefined;
  let closing = false;
  let restarts = 0;
  // S8-06: the gateway stopped. The host reads its address and key once, so it starts after the gateway is back. `renewal` is
  // an address that came later: it waits until nothing runs in the host.
  let gatewayDown = false;
  let renewal: McpEndpoint | undefined;
  let leavingHost: Electron.UtilityProcess | undefined;
  /** The session that was open when the connection to Codex broke: the person comes back to it, not to an empty chat. */
  let interrupted: { owner: string; session: string } | undefined;
  let scheduled: NodeJS.Timeout | undefined;

  function updateAccount(value: AuthStatus, reset = false, owner?: string, plan = false) {
    // Completing a shutdown request or reaping a child may happen after
    // SQLite has closed. Never rebuild the profile or reset chat on exit.
    if (closing) return;
    const changed = currentOwner !== owner || managed !== plan;
    // Decisions wait out a broken connection, never a sign-out or another account.
    if (value.online && owner !== notesOwner) { notes.clear(); notesOwner = owner; }
    if (!value.available) hostSession = undefined;
    currentOwner = owner;
    managed = plan;
    // Without a connection nobody knows who is signed in: the shells ended with it and stay to be read.
    if (value.online) terminals.signedIn(value.available ? owner : undefined);
    if (changed) {
      try { rebuild(); } catch {
        currentOwner = undefined;
        logs.log('error', 'profile.failed', 'Память профиля недоступна');
      }
    }
    value = { ...value, memoryAccess: !value.available ? 'unavailable' : canUseMemory() ?
      'ready' : !currentOwner || smoke ? 'unavailable' : managed ? 'managed' : 'differentAccount' };
    if (changed || reset || (account.available && (!value.available || value.method !== account.method))) {
      tools?.clear();
      tools?.resetChats();
      programs?.reset();
      accepted.clear();
      chat.generation = ++generation;
      playback?.disconnected();
      questionThread = undefined;
      chatTurn = undefined;
      leaving = undefined;
      finishWork();
      routes.reset(value.available ? currentOwner : undefined);
      memory.resetChat();
    }
    if (!account.online && value.online) {
      logs.log('info', 'codex.ready', 'Соединение с сервером Codex установлено', { source: 'codex-host' });
    }
    const ready = !account.available && value.available;
    const signed = account.available !== value.available || account.method !== value.method || account.online !== value.online;
    account = value;
    if (ready) routes.sweep();
    if (ready && interrupted) {
      const { owner: before, session: id } = interrupted;
      interrupted = undefined;
      if (before === currentOwner) void Promise.resolve(handlers['chat.open']!({ threadId: 'main', generation: chat.generation, id })).catch(() => { /* It is in the list. */ });
    }
    if (changed || reset) watchSession?.();
    publish('auth.changed', account);
    if (signed && !smoke) void computer.accountChanged();
  }
  /** What a broken answer had written stays in the session (S8-07). */
  function keepWritten() {
    const text = written.text && writtenSoFar(written.text, value => redactor.text(value, 250_000)).trim();
    if (text) chat.messages.push({ role: 'assistant', text: '_Ответ не закончен._\n\n' + text });
    return !!text;
  }
  function disconnect() {
    // The account goes with the connection, and the chat with the account: saved while there is still an owner.
    if (chat.busy && keepWritten()) try { routes.record(); } catch { /* The question is saved already. */ }
    if (currentOwner && chat.session && chat.messages.length) interrupted = { owner: currentOwner, session: chat.session };
    playback?.disconnected();
    for (const settle of [...pending.values()]) settle({ type: 'fault', code: 'offline' });
    updateAccount(offline);
  }
  function receive(raw: unknown) {
    const result = hostMessage.safeParse(raw);
    if (!result.success) return;
    const message = result.data;
    if ('id' in message && message.id && !pending.has(message.id)) return;
    if (message.type === 'terminalOutput' || message.type === 'terminalExit') {
      if (!closing) terminals.receive(message);
      return;
    }
    if (closing) {
      if ((message.type === 'ok' || message.type === 'fault') && message.id) pending.get(message.id)?.(message);
      return;
    }
    if (message.type === 'revokeTools') {
      for (const [id, ctx] of contexts) {
        if (ctx.session !== message.session || (message.threadId && message.threadId !== ctx.access?.lease.threadId)) continue;
        ctx.verified = false;
        ctx.access?.release();
        contexts.delete(id);
      }
      if (!message.threadId && hostSession === message.session) hostSession = undefined;
      return;
    }
    if (message.type === 'bindTools') {
      const ctx = contexts.get(message.id);
      try {
        let lease;
        if (ctx && mode === 'live' && message.verified && !ctx.verified && ctx.access?.lease.threadId === message.threadId &&
            message.session === ctx.session && message.session === hostSession) {
          ctx.verified = true;
          lease = ctx.access.lease;
        } else if (ctx && !ctx.access && !message.verified && !smoke && endpoint && tools && message.session === ctx.session && message.session === hostSession) {
          const access = tools.issue(endpoint, { session: ctx.session, account: currentOwner, threadId: message.threadId, ...ctx.scope },
            // Outside the test profile the core itself notes what the calls did: the answer's links come from
            // here, never from the model. A conversation keeps its key, because its app-server reads it once.
            { ...(ctx.scope.conversation && { outside: () => outside(message.id) }),
              ...(mode === 'live' && { stable: !ctx.scope.runId, verified: () => ctx.verified === true,
                ...(ctx.scope.area === 'personal' && { lifetime: chatTime }),
                completed: (name, args, result) => { noteReceipt(ctx.turn, name, args, result); } }) });
          ctx.access = access;
          lease = access.lease;
          if (ctx.scope.role === 'chat' && !ctx.scope.area && accepted.has(message.threadId)) {
            lease = { ...lease, accepted: accepted.get(message.threadId) };
            accepted.delete(message.threadId);
          }
        }
        worker?.postMessage(hostRequest.parse({ id: message.id, method: 'grantTools', threadId: message.threadId, lease }));
      } catch { pending.get(message.id)?.({ type: 'fault', code: 'unauthorized' }); }
      return;
    }
    if (message.type === 'thread') {
      if (chatTurn === message.id) routes.attach(message.thread);
      return;
    }
    if (message.type === 'askComputer') {
      const { id, nonce, ask } = message;
      const over = new AbortController();
      const turn = chatTurn === id && mode === 'live' ? desk : undefined;
      asked.set(nonce, over);
      void (turn ? turn.ask(ask, over.signal) : Promise.resolve(false)).catch(() => false).then(allowed => {
        asked.delete(nonce);
        if (!over.signal.aborted) worker?.postMessage(hostRequest.parse({ id, method: 'computerDecided', nonce, allowed }));
      });
      return;
    }
    if (message.type === 'askOver') { asked.get(message.nonce)?.abort(); return; }
    if (message.type === 'progress') {
      if (chatTurn === message.id && chat.busy) progress({ ...(message.text !== undefined && { text: message.text }),
        ...(message.step !== undefined && { step: message.step ?? undefined }) });
      return;
    }
    if (message.type === 'computerLost') {
      if (message.id === chatTurn) computer.lost();
      return;
    }
    if (message.type === 'usage') {
      if (chatTurn === message.id && chat.busy) {
        routes.measure(message.context);
        publish('chat.changed', chat);
      }
      return;
    }
    if (message.type === 'screenResumed') {
      if (mode === 'replay' && playback?.threadId === message.threadId && playback.runId === message.runId) {
        const resume = resumes.get(message.id);
        resumes.delete(message.id);
        resume?.();
      }
      return;
    }
    if (message.type === 'screenAction') {
      if (mode === 'replay' && playback?.threadId === message.threadId && playback.runId === message.runId) {
        const { text, next } = message.action;
        playback.emit({ ...message.action, text: redactor.text(text, 180), next: next && redactor.text(next, 180) });
      }
      return;
    }
    if (message.type === 'account') {
      hostSession = message.session;
      updateAccount({ ...offline, online: true, method: message.method, available: !!message.method, pending: message.pending, loginError: message.loginError }, message.reset, message.owner, message.managed);
    }
    if (message.type === 'restarted') {
      logs.log('warn', 'server.restarted', 'Сервер Codex перезапущен', { source: 'codex-host' });
      return;
    }
    if (message.id) pending.get(message.id)?.(message);
    else if (message.type === 'fault') disconnect();
  }
  function spawnHost() {
    if (closing || worker || gatewayDown || (mode !== 'replay' && !existsSync(binary))) return;
    const env: NodeJS.ProcessEnv = {
      HOME: paths.profile, USERPROFILE: paths.profile, CODEX_HOME: paths.home, FLOW_USER_HOME: homedir(),
      FLOW_CODEX_MODE: mode, FLOW_CODEX_VERSION: CODEX_VERSION, FLOW_CODEX_BINARY: binary, FLOW_CHAT_CWD: paths.cwd,
    };
    if (mode === 'live' && endpoint) env.FLOW_GATEWAY_TOKEN = endpoint.token;
    for (const key of ['no_proxy', 'PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY',
      'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = utilityProcess.fork(join(__dirname, 'codex-host.cjs'), [], {
      serviceName: 'Flow Codex', env, cwd: paths.cwd, stdio: 'ignore',
    });
    worker = child;
    child.on('message', receive);
    child.once('exit', () => {
      child.off('message', receive);
      if (worker !== child) return;
      worker = undefined;
      terminals.lost();
      disconnect();
      if (closing) return;
      if (leavingHost === child) {
        leavingHost = undefined;
        if (!gatewayDown) void status();
        return;
      }
      logs.log('error', 'host.exit', 'Процесс Codex остановлен', { source: 'codex-host' });
      if (++restarts <= 3) scheduled = setTimeout(() => { void status(); }, 500 * 2 ** (restarts - 1));
    });
  }

  async function invoke(command: AgentCommand, timeoutMs = 35_000, onResume?: () => void, scope?: Scope,
    mail?: { user: string; signal: AbortSignal; authorized: () => boolean }, begun?: (id: string) => void): Promise<HostMessage> {
    // A terminal's close goes on while the app quits: it hangs up the shell's background jobs, which Codex alone would leave.
    if (closing && command.method !== 'shutdown' && command.method !== 'terminalClose') return { type: 'fault', code: 'offline' };
    if (!closing) spawnHost();
    const child = worker;
    if (!child) return { type: 'fault', code: 'offline' };
    const id = randomUUID();
    begun?.(id);
    const canBind = !!scope && !smoke && !!tools && !!endpoint && !!hostSession &&
      (command.method === 'send' || command.method === 'graphAgent' || command.method === 'interfaceCheck');
    const raw = hostRequest.parse({ ...command, id, ...(canBind ? { tools: true, session: hostSession } : {}) });
    const turn: ToolTurn = { links: [] };
    if (canBind) contexts.set(id, { scope, session: hostSession!, turn });
    return new Promise(resolve => {
      const timer = setTimeout(() => settle({ type: 'fault', code: 'timeout' }), timeoutMs);
      function settle(reply: HostMessage) {
        contexts.get(id)?.access?.release();
        contexts.delete(id);
        pending.delete(id);
        resumes.delete(id);
        clearTimeout(timer);
        if (renewal && !pending.size) setImmediate(renew);
        // One link per thing, the latest twelve: a live turn may call many tools.
        const links = mode === 'live' ? turn.links.filter((link, i) => !turn.links.slice(0, i).some(prior => JSON.stringify(prior) === JSON.stringify(link))).slice(-12) : [];
        resolve(links.length && (reply.type === 'answer' || reply.type === 'fault') ? { ...reply, links } : reply);
      }
      if (onResume) resumes.set(id, onResume);
      // The private port is the only place where the candidate model input meets the
      // active vault redactor. Reply only once, without returning any of the checked text.
      const epoch = generation;
      let checked = false, allowed = false;
      pending.set(id, reply => {
        if (reply.type !== 'checkMail') {
          if (reply.type === 'computerMail' && reply.answer.items.length && !allowed)
            return settle({ type: 'fault', code: 'unauthorized' });
          return settle(reply);
        }
        const { session, runId, threadId, nonce, rows } = reply;
        try {
          allowed = !checked && !!mail && mode === 'live' && worker === child && command.method === 'computerMail' &&
            command.task.runId === runId && command.task.threadId === threadId && session === command.session &&
            (!command.task.exchange || isDeepStrictEqual(rows, command.task.exchange.map(({ subject, preview }, i) =>
              ({ id: String(i + 1), subject, preview })))) &&
            session === hostSession && reply.owner === mail.user && owner(epoch) === mail.user && account.method === 'chatgpt' &&
            !mail.signal.aborted && mail.authorized() && !redactor.containsSecret(JSON.stringify(rows));
          checked = true;
          child.postMessage(hostRequest.parse({ method: 'mailChecked', id, nonce, session, threadId, runId, allowed }));
        } catch { settle({ type: 'fault', code: 'unauthorized' }); }
      });
      try { child.postMessage(raw); } catch { settle({ type: 'fault', code: 'offline' }); }
    });
  }

  async function status() {
    if (closing || changingAuth) return account;
    const result = await invoke({ method: 'status' });
    if (result.type === 'fault' && result.code !== 'busy' && !changingAuth) updateAccount(offline);
    return account;
  }

  function ensureThread(id: string) {
    if (id !== chat.threadId) throw new Error('Неизвестный чат.');
  }

  /** What the running answer shows. Later changes replace earlier ones, so every message is whole. */
  function progress(change: typeof written) {
    written = { ...written, ...change };
    const { text } = written, step = written.screen ? { server: 'flow', tool: 'screen' } : written.step;
    const title = step && 'title' in step && step.title && redactor.text(step.title, 200);
    chat.progress = { ...(text && { text: writtenSoFar(text, value => redactor.text(value, 256_000)) }),
      ...(step && { step: { server: step.server, tool: step.tool, ...(title && { title }) } }) };
    publish('chat.progress', { generation, ...chat.progress });
  }
  function finishWork() {
    desk?.end();
    desk = undefined;
    written = {};
    showed = false;
    delete chat.progress;
  }
  /** The conversation now holds what a site, a server or a program showed: Codex does not remember it (S8-07). */
  function outside(request: string) {
    if (chatTurn !== request || chat.external) return;
    chat.external = true;
    showed = chat.memoryEnabled;
    chat.memoryEnabled = false;
    chat.memoryAvailable = false;
    try { routes.remember(); } catch { /* The next record of the session keeps it. */ }
    publish('chat.changed', chat);
  }
  /**
   * What became of a card of a conversation. An approval lets the agent go on, the rest waits for the next message and is
   * shown at once. Returns whether the conversation is open: a closed one hears it when the person opens it.
   */
  function decided(conversation: string, { text, shown, ...decision }: Decision) {
    if (closing || mode !== 'live') return false;
    if (!notes.has(conversation) && notes.size >= 50) notes.delete(notes.keys().next().value!);
    notes.set(conversation, [...notes.get(conversation) ?? [], { ...decision, text: redactor.text(text, noteLimit),
      ...(shown && { shown: redactor.text(shown, noteLimit * 3) }) }]);
    tell();
    proceed();
    return chat.session === conversation && chat.route?.kind === 'personal';
  }
  const stale = (note: Decision) => note.until !== undefined && note.until <= Date.now();
  const free = () => !!chat.session && chat.route?.kind === 'personal' && !!hostSession && !closing && !changingAuth && !chat.busy &&
    !memory.changing() && account.available;
  const shownNote = (note: Decision): ChatMessage => stale(note) ? { role: 'user', text: outdated, notice: true } :
    { role: 'user', text: note.shown ?? note.text, ...(note.notice ? { notice: true } : { decision: true }) };
  /** Shows in the open chat what lets nobody go on. The agent gets it with the next message. */
  function tell() {
    const quiet = free() ? notes.get(chat.session!)?.filter(note => !note.told && (!note.go || stale(note))) : undefined;
    if (!quiet?.length) return;
    chat.messages = [...chat.messages, ...quiet.map(shownNote)].slice(-100);
    for (const note of quiet) note.told = true;
    try { routes.record(); } catch { /* The next record of the session keeps it. */ }
    publish('chat.changed', chat);
  }
  function proceed() {
    if (!free() || !notes.get(chat.session!)?.some(note => note.go && !stale(note))) return;
    noteMessage?.();
    try { say(); } catch { logs.log('warn', 'turn.failed', 'Не удалось продолжить чат после решения', { source: 'codex-host' }); }
  }
  /** Sends a message of the person, the decisions made meanwhile, or both. The caller has checked that the chat is free. */
  function say(text?: string, branch?: string) {
    const live = mode === 'live';
    // S8-07: one chat with every tool. An API key has no owner, and tools belong to somebody.
    const personal = chat.route?.kind === 'personal' && !smoke && !!tools && !!endpoint && !!currentOwner;
    // Whole decisions, oldest first, as many as fit. The rest goes with the next turn.
    const waiting = chat.route?.kind === 'personal' && chat.session ? notes.get(chat.session) ?? [] : [];
    let room = notesLimit;
    const over = waiting.findIndex(note => (room -= note.text.length + 2) < 0), kept = over < 0 ? waiting : waiting.slice(0, over);
    const rows: ChatMessage[] = [...kept.filter(note => !note.told).map(shownNote), ...(text === undefined ? [] : [{ role: 'user' as const, text }])];
    if (!kept.length && text === undefined) return;
    // A session in a branch is not remembered: its thread holds the code.
    if (branch !== undefined) chat.memoryEnabled = false;
    const policy = memory.forChat();
    const past = live ? routes.past : () => { const { resume } = routes.past(); return { resume }; };
    const before = chat.messages;
    chat.busy = true;
    delete chat.error;
    chat.messages = [...before, ...rows].slice(-99);
    // The session is saved with the question already, so that a crash leaves it in the list with its thread.
    try { if (!questionThread) routes.record(); }
    catch (error) { chat.busy = false; chat.messages = before; throw error; }
    if (waiting.length > kept.length) notes.set(chat.session!, waiting.slice(kept.length));
    else if (kept.length) notes.delete(chat.session!);
    // An approval opens its program to the answer that carries it out. If that answer cannot work there, it is spent.
    const granted = kept.flatMap(note => note.app && !stale(note) ? [note.app] : []);
    const input = [...kept.map(note => stale(note) ? outdated : note.text), ...(text === undefined ? [] : [text])].join('\n\n');
    publish('chat.changed', chat);
    logs.log('info', 'turn.start', 'Сообщение передано Codex', { source: 'codex-host' });
    const started = generation, session = hostSession!, conversation = chat.session;
    const mine = ++turnSerial;
    const settle = (reply: HostMessage) => { if (generation === started && turnSerial === mine) finish(reply); };
    const facts = live && personal ? conversations?.facts?.() : undefined;
    const scope: Scope | undefined = personal ? { role: 'chat', area: 'personal', conversation } :
      chat.route?.kind === 'design' ? { role: 'chat' } : chat.route?.kind === 'watch' ? { role: 'chat', area: 'watch' } : undefined;
    const ask = (work: { code?: BranchChat['code']; computer?: DesktopBundle }) => {
      if (work.computer && conversation) desk = programs?.begin(conversation, granted, {
        waiting: screen => { if (chat.busy) progress({ screen }); },
        used: () => { if (chatTurn) outside(chatTurn); },
      });
      return invoke({ method: 'send', session, threadId: chat.threadId, text: input, memory: policy, ...past(),
        ...(personal && { purpose: 'personal' as const, ...(facts && !redactor.containsSecret(facts) && { facts: facts.slice(0, 16_000) }) }),
        ...(work.code && { code: work.code }), ...(work.computer && desk && { computer: work.computer }), ...(chat.model && { choice: chat.model }) },
      live && personal ? chatTime : turnTime, undefined, scope, undefined, request => { chatTurn = request; });
    };
    // What the message needs first: the branch's working copy, or the check of Computer Use.
    const prepare = branch !== undefined ? async () => {
      const found = await conversations?.branch?.(branch);
      if (!found || found.perimeter) throw new Error('Ветка недоступна.');
      return { code: found.code };
    } : live && personal && programs ? async () => ({
      computer: await Promise.race([computer.usable().catch(() => undefined), delay(checkTime, undefined, { ref: false })]),
    }) : undefined;
    const action = questionThread ? invoke({ method: 'question', session, threadId: questionThread, text: input }) :
      !prepare ? ask({}) : (() => {
        const turn = leaving = { cancelled: false };
        // The marker stays until the message leaves or the turn ends, so every stop meanwhile lands on it.
        const release = () => { if (leaving === turn) leaving = undefined; };
        return prepare().then(work => {
          release();
          // Checked again just before the message leaves: the person may have stopped it or turned the perimeter on.
          if (turn.cancelled || generation !== started || branch !== undefined && conversations?.branchRoute?.(branch)?.perimeter !== false)
            return { type: 'fault', code: 'interrupted' } as const;
          return ask(work);
        }, error => { release(); throw error; });
      })();
    void action.then(settle, () => settle({ type: 'fault', code: 'offline' }));
  }

  function finish(reply: HostMessage, commit?: string) {
    chat.busy = false;
    chatTurn = undefined;
    leaving = undefined;
    turnSerial++;
    const forgets = showed;
    if (reply.type === 'fault') keepWritten();
    finishWork();
    questionThread = undefined;
    if (reply.type === 'question' && chat.route?.kind === 'question' && routes.readable(chat.route, commit)) {
      chat.messages.push({ role: 'assistant', text: redactor.text(reply.answer.text, 2000), references: reply.answer.references, ...(commit && { commit }) });
    } else if (reply.type === 'answer') {
      chat.messages.push({ role: 'assistant', text: redactor.text(reply.text, 256_000), ...(reply.links && { links: reply.links }) });
      logs.log('info', 'turn.completed', 'Ответ Codex получен', { source: 'codex-host' });
    } else {
      if (reply.type === 'fault' && reply.links?.length) {
        chat.messages.push({ role: 'assistant', text: 'Запрос не завершён. Уже сохранённые результаты доступны по ссылкам.', links: reply.links });
      }
      chat.error = reply.type === 'fault' && reply.code !== 'busy' ? reply.code : 'failed';
      if (chat.error === 'cancelUnconfirmed' || chat.error === 'timeout') routes.detach();
      logs.log('warn', 'turn.failed', 'Запрос Codex прерван', { source: 'codex-host', data: { reason: chat.error } });
    }
    chat.messages = chat.messages.slice(-100);
    try { routes.record(); } catch { chat.error = 'failed'; }
    publish('chat.changed', chat);
    // Codex stops learning from such a thread by itself; its mode says so too, before the next message.
    if (forgets) void invoke({ method: 'memory', threadId: chat.threadId, enabled: false, thread: routes.thread() }, 10_000).catch(() => {});
    setImmediate(() => { tell(); proceed(); });
  }

  const computer = computerStatus({
    account: () => account, refreshAccount: status, enabled: () => application?.() ?? true,
    // The rehearsal build answers for Codex itself (company-chat.mjs): it needs no application of OpenAI and starts none.
    runtime: rehearsalCodex ? { find: async () => ({ bundle: '/Applications/ChatGPT.app', version: 'rehearsal' }) } : createComputerRuntime(),
    async start(bundle) {
      const reply = await invoke({ method: 'computerStatus', computer: bundle }, 90_000);
      return reply.type === 'computer' && reply.ready;
    },
    publish: state => publish('computerUse.changed', state),
    log: ({ reason, version }) => logs.log('info', 'computer.status', 'Состояние Computer Use изменилось', {
      source: 'codex-host', data: { reason, ...(version && { version }) } }),
  });
  const checkComputer = () => { if (!closing && !smoke) void computer.status().catch(() => {}); };
  app.on('browser-window-focus', checkComputer);
  async function mutateAccount(command: Extract<AgentCommand, { method: 'login' | 'logout' }>) {
    const result = await invoke(command);
    if (result.type === 'fault' && result.code === 'timeout') {
      // The host serializes this read behind the original request. Late
      // account replies with an expired id cannot modify the local session.
      const synced = await invoke({ method: 'status' }, 95_000);
      if (synced.type !== 'account') updateAccount(offline);
      if (command.method === 'login' && command.auth === 'chatgpt' && synced.type === 'account' && synced.pending) {
        // No browser received the stale login URL. Retire that pending login
        // without logging out an account that completed during the status read.
        const cancelled = await invoke({ method: 'logout', pendingOnly: true });
        if (cancelled.type === 'account' && !cancelled.method && !cancelled.pending) {
          updateAccount({ ...account, loginError: 'failed' });
        }
        return cancelled;
      }
      return synced;
    }
    return result;
  }
  async function changeAuth(action: () => Promise<AuthStatus>) {
    if (closing || changingAuth || chat.busy || helping.size || memory.changing()) throw new Error('Чат занят.');
    changingAuth = true;
    try { return await action(); }
    finally { changingAuth = false; watchSession?.(); }
  }
  function accessChanged() {
    checkComputer();
    if (chat.route?.kind !== 'question' || (!chat.busy && !chat.messages.length) ||
        (routes.readable(chat.route) && chat.messages.every(message => routes.readable(chat.route, message.commit)))) return;
    if (questionThread && (!chat.route.project || dispatchedQuestion === questionThread)) void invoke({ method: 'cancel', threadId: questionThread }, 4000).catch(() => {});
    questionThread = undefined;
    routes.renew();
    chat.generation = ++generation;
    memory.resetChat();
  }

  // A live helper of a process gets the time of a run, and the names of the company's connections as data.
  const turnTime = mode === 'live' ? 300_000 : 205_000;
  function assistant() {
    if (mode !== 'live') return {};
    const facts = conversations?.facts?.();
    return { purpose: 'assistant', ...(facts && !redactor.containsSecret(facts) && { facts: facts.slice(0, 16_000) }) } as const;
  }
  async function models() {
    if (smoke) return [];
    const reply = await invoke({ method: 'models' }, 15_000);
    if (reply.type !== 'models') throw new Error('Models unavailable');
    return reply.models;
  }
  const handlers: Handlers = {
    'repos.ask': input => {
      ensureThread(input.threadId);
      const project = chat.route?.kind === 'question' && chat.route.project;
      const user = owner(input.generation);
      const session = hostSession;
      const projects = conversations?.projects;
      if (!session || !user || !project || !projects || chat.busy || memory.changing() ||
          project.id !== input.project.id || project.revision !== input.project.revision ||
          project.workspace !== input.project.workspace || !projects.allowed(project) ||
          input.text !== sampleQuestion || redactor.containsSecret(input.text)) throw new Error('Project unavailable');
      const threadId = randomUUID();
      const current = () => questionThread === threadId && session === hostSession && user === owner(input.generation);
      questionThread = threadId;
      dispatchedQuestion = undefined;
      noteMessage?.();
      chat.busy = true;
      delete chat.error;
      chat.messages = [...chat.messages.slice(-98), { role: 'user', text: input.text }];
      publish('chat.changed', chat);
      void projects.run(project.id, project.revision, current, async lease => {
        lease.verify();
        dispatchedQuestion = threadId;
        const reply = await invoke({ method: 'question', session, threadId, slot: lease.slot, text: input.text });
        if (reply.type !== 'question' || redactor.containsSecret(JSON.stringify(reply.answer))) throw new Error('No reference');
        for (const ref of reply.answer.references) trainingExcerpt(project.id, ref);
        return { reply, commit: lease.slot.commit };
      }).then(result => {
        if (current()) finish(result.reply, result.commit);
      }, () => { if (current()) finish({ type: 'fault', code: 'failed' }); });
      return { threadId };
    },
    ...computer.handlers,
    ...memory.handlers,
    ...processCodexMemory({ live: mode === 'live', invoke: command => invoke(command, 35_000),
      online: () => !closing && !changingAuth && account.available,
      open: url => shell.openExternal(loginUrl(url)),
      confirm: async () => (await dialog.showMessageBox({
        type: 'warning', message: 'Сбросить память процессов?',
        detail: 'Codex забудет всё, что запомнил в прогонах процессов. Память чата не изменится. Отменить это действие нельзя.',
        buttons: ['Отмена', 'Сбросить память процессов'], defaultId: 0, cancelId: 0,
      })).response === 1,
      audit: action => audit?.(action) }),
    ...routes.handlers,
    ...terminals.handlers,
    'chat.open': async input => {
      await routes.handlers['chat.open']!(input);
      tell();
      proceed();
      return chat;
    },
    'chat.remove': async input => {
      const result = await routes.handlers['chat.remove']!(input);
      notes.delete(input.id);
      programs?.forget(input.id);
      removed?.(input.id);
      return result;
    },
    'auth.status': status,
    'auth.signIn': ({ method }) => changeAuth(async () => {
      if (account.available || account.pending) return account;
      if ((smoke || mode === 'replay') && method !== 'chatgpt') throw new Error('Для проверки нужен вход через ChatGPT.');
      const key = method === 'apiKey' && mode !== 'replay'
        ? await vault.resolve('${secret:openai}', new Set(['openai'])) : undefined;
      const reply = await mutateAccount({ method: 'login', auth: method, apiKey: typeof key === 'string' ? key : undefined });
      if (closing) throw new Error('Сеанс завершён.');
      if (reply.type === 'loginUrl' && method === 'chatgpt' && mode !== 'replay') {
        try {
          await shell.openExternal(loginUrl(reply.url));
        } catch {
          await mutateAccount({ method: 'logout', pendingOnly: true });
          throw new Error('Не удалось открыть страницу входа.');
        }
        if (!account.available) updateAccount({ ...offline, online: true, pending: true });
      } else if (reply.type !== 'account') throw new Error('Не удалось начать вход.');
      return account;
    }),
    'auth.signOut': ({ pendingOnly }) => changeAuth(async () => {
      if (pendingOnly && !account.pending) return account;
      const reply = await mutateAccount({ method: 'logout', pendingOnly: pendingOnly || account.pending ? true : undefined });
      if (closing) throw new Error('Сеанс завершён.');
      if (pendingOnly && reply.type === 'account' && reply.method) return account;
      if (reply.type !== 'account' || reply.method || reply.pending) throw new Error('Не удалось завершить сеанс.');
      memory.resetChat();
      return account;
    }),
    'settings.models': models,
    'chat.model': async ({ threadId, generation: expected, ...choice }) => {
      ensureThread(threadId);
      // An account without a saved history chooses too: the choice then lives until the next session.
      const current = () => expected === generation && !closing && !changingAuth && !!hostSession && account.available;
      const known = current() && (await models()).find(item => item.id === choice.model);
      if (!known || (choice.effort && !known.efforts.includes(choice.effort))) throw new Error('Модель недоступна.');
      if (!current()) throw new Error('Аккаунт изменился.');
      // Codex would keep the effort of the earlier model, so the new one always comes with its own.
      const effort = choice.effort ?? known.effort;
      routes.choose({ model: known.id, ...(effort && { effort }) });
      publish('chat.changed', chat);
      return chat;
    },
    'chat.state': id => { ensureThread(id); accessChanged(); return chat; },
    'chat.send': ({ threadId, requestId, text, generation: expected }) => {
      ensureThread(threadId);
      if (expected !== generation || !hostSession) throw new Error('Аккаунт изменился.');
      if (closing || changingAuth || chat.busy || memory.changing() || !account.available) throw new Error('Чат недоступен.');
      const safe = text.trim();
      if (mode === 'smoke' && safe !== smokePrompt) throw new Error('Допустим только проверочный запрос.');
      if (redactor.containsSecret(safe)) throw new Error('Возможные секретные данные.');
      if (chat.route?.kind === 'process') {
        if (routes.dispatch(chat.route, requestId, safe)) noteMessage?.();
        publish('chat.changed', chat);
        return null;
      }
      if (chat.route?.kind === 'question' && chat.route.project) throw new Error('Use the selected project');
      // S7-11: a session in a branch sees the branch's code; with the perimeter flag on it does not start at all.
      const branch = chat.route?.kind === 'branch' ? chat.route.branch : undefined;
      if (branch !== undefined) {
        const perimeter = conversations?.branchRoute?.(branch)?.perimeter;
        if (perimeter === undefined) throw new Error('Ветка недоступна.');
        if (perimeter) throw new Error('Код этого репозитория не покидает периметр.');
        if (mode === 'smoke') throw new Error('Чат недоступен.');
      }
      if (!chat.messages.length) rebuild();
      questionThread = chat.route?.kind === 'question' ? routes.question(safe) : undefined;
      if (chat.route?.kind === 'watch' && !routes.claimWatch(requestId, safe)) return null;
      noteMessage?.();
      say(safe, branch);
      return null;
    },
    'chat.cancel': async id => {
      ensureThread(id);
      // Stopped is stopped: what the person has approved so far waits for their next message, and its program asks again.
      if (chat.busy) for (const note of notes.get(chat.session ?? '') ?? []) { delete note.go; delete note.app; }
      if (chat.busy && leaving) {
        // Not in Codex yet: it never goes there.
        leaving.cancelled = true;
        finish({ type: 'fault', code: 'interrupted' });
        return null;
      }
      if (chat.busy) {
        // From now on no program is touched, whether or not Codex confirms the stop.
        desk?.end();
        if (chat.route?.kind === 'question' && chat.route.project) {
          if (!questionThread) throw new Error('Остановка уже запрошена.');
          const cancelled = questionThread;
          const before = generation;
          questionThread = undefined;
          const confirmed = dispatchedQuestion !== cancelled ||
            (await invoke({ method: 'cancel', threadId: cancelled }, 4000).catch(() => undefined))?.type === 'ok';
          if (generation === before) finish({ type: 'fault', code: confirmed ? 'interrupted' : 'cancelUnconfirmed' });
          if (!confirmed) throw new Error('Не удалось подтвердить остановку вопроса.');
          return null;
        }
        for (const [id, context] of contexts) if (context.scope.role === 'chat') {
          context.access?.release();
          contexts.delete(id);
        }
        const reply = await invoke({ method: 'cancel', threadId: questionThread ?? id });
        if (reply.type !== 'ok') throw new Error('Не удалось подтвердить остановку хода.');
      }
      return null;
    },
  };

  async function close() {
    if (chat.busy && keepWritten()) try { routes.record(); } catch { /* The question is saved already. */ }
    written = {};
    closing = true;
    account = offline;
    hostSession = undefined;
    ++generation;
    computer.close();
    app.off('browser-window-focus', checkComputer);
    programs?.reset();
    clearTimeout(scheduled);
    routes.close();
    terminals.close();
    disconnect();
    playback = undefined;
    const child = worker;
    if (child) {
      try { await invoke({ method: 'shutdown' }, 4000); }
      finally {
        child.off('message', receive);
        if (worker === child) child.kill();
      }
    }
  }
  function gatewayLost() {
    if (closing) return;
    tools?.clear();
    endpoint = renewal = undefined;
    gatewayDown = true;
    // The processes of Codex know the old address. Whatever answers there now is not Flow.
    leavingHost = worker;
    worker?.kill();
    rebuild();
  }
  /** The gateway works again, or, without an address, will not soon: then Codex works without the tools for now. */
  function gatewayBack(next?: McpEndpoint) {
    if (closing) return;
    gatewayDown = false;
    renewal = next;
    if (!next || !worker) { renew(); void status(); }
    else if (!pending.size) renew();
  }
  function renew() {
    if (closing || !renewal || worker && pending.size) return;
    endpoint = renewal;
    renewal = undefined;
    tools?.resetChats();
    rebuild();
    leavingHost = worker;
    worker?.kill();
  }
  async function workflow(task: WorkflowTask, signal: AbortSignal) {
    // Outside the test profile (S6-17.3d2) only a task the core scoped to one repository and one error.
    if (mode === 'smoke' || closing || redactor.containsSecret(JSON.stringify(task)) ||
        mode === 'live' && (task.scope?.code !== true || !task.issue || !task.model)) throw new Error('Workflow disabled');
    signal.throwIfAborted();
    const abort = () => { void invoke({ method: 'cancel', threadId: task.threadId }, 4000); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = await invoke({ method: 'workflow', task }, mode === 'live' ? 960_000 : 30_000);
      signal.throwIfAborted();
      if (reply.type !== 'workflow' || redactor.containsSecret(JSON.stringify(reply.answer)) ||
          (task.binding && reply.answer.model !== (task.binding.model === 'default' ? 'replay-' + task.role : task.binding.model))) {
        abort(); throw new Error('Workflow failed');
      }
      return { ...reply.answer, report: redactor.text(reply.answer.report, 500) };
    } finally { signal.removeEventListener('abort', abort); }
  }
  const helping = new Set<string>();
  async function assist({ id, version, text, generation: expected }: AssistantRequest): Promise<AssistantReply> {
    if (expected !== generation || smoke || !hostSession || !tools || !endpoint || closing || changingAuth || !account.available ||
        helping.has(id) || helping.size >= 4 || redactor.containsSecret(text)) throw new Error('Assistant unavailable');
    const threadId = 'assistant-' + id;
    const session = hostSession;
    helping.add(id);
    try {
      const result = await invoke({
        method: 'send', session, threadId, text, focus: { id, version },
        memory: { enabled: false, disableOnExternalContext: true, minimumRemaining: 0 }, ...assistant(),
      }, turnTime, undefined, { role: 'assistant', workflowId: id });
      if (generation !== expected || session !== hostSession) throw new Error('Account changed');
      if (result.type === 'fault' && result.links?.length) return {
        text: 'Запрос прерван после сохранения черновика. Продолжите проверку и согласование на схеме.', links: result.links,
      };
      if (result.type !== 'answer' || redactor.containsSecret(result.text)) throw new Error('Failed');
      // A live answer is free text; the panel shows a plain one without links.
      const reply = mode === 'live' ? plainText(result.text, 2000) : result.text;
      if (!reply) throw new Error('Failed');
      return { text: reply, links: result.links ?? [] };
    } finally { helping.delete(id); }
  }
  function owner(expected?: number) {
    // S6-17.3e1: the signed-in employee owns runs, cards, notes and settings outside the test profile too.
    if (closing || changingAuth || smoke || !hostSession || !account.available || (expected !== undefined && expected !== generation))
      return;
    return currentOwner;
  }
  async function checkWatch(user: string, input: WatchCheck, signal: AbortSignal) {
    const session = hostSession;
    if (owner() !== user || !session || changingAuth || redactor.containsSecret(JSON.stringify(input))) throw new Error('Watch disabled');
    const threadId = randomUUID();
    signal.throwIfAborted();
    const abort = () => { void invoke({ method: 'cancel', threadId }, 4000).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = await invoke({ method: 'watchCheck', input, threadId, session }, mode === 'live' ? 100_000 : 20_000);
      signal.throwIfAborted();
      if (session !== hostSession || owner() !== user || reply.type !== 'watchVerdict') {
        abort();
        throw new Error('Watch check failed');
      }
      return reply.verdict;
    } finally { signal.removeEventListener('abort', abort); }
  }
  // A separate read-only question in a verified training worktree. It never
  // borrows a personal chat, its history, or an inbound message as a prompt.
  async function communicationQuestion(revision: number, current: () => boolean, signal: AbortSignal) {
    const user = owner(), session = hostSession, projects = conversations?.projects;
    if (mode !== 'replay' || !user || !session || !projects || closing) throw new Error('Unavailable');
    const active = () => !closing && !signal.aborted && user === owner() && session === hostSession && current();
    const project = 'catalog-api';
    const result = await projects.run(project,revision,active,async lease => {
      const threadId = randomUUID();
      const abort = () => { void invoke({ method:'cancel', threadId },4000).catch(() => {}); };
      signal.addEventListener('abort',abort,{ once:true });
      try {
        lease.verify();
        if (!active()) throw new Error('Profile changed');
        const reply = await invoke({ method:'question', session,threadId,slot:lease.slot,text:sampleQuestion });
        if (!active() || reply.type !== 'question' || redactor.containsSecret(JSON.stringify(reply.answer)))
          throw new Error('Question failed');
        const citation = reply.answer.references[0]!;
        if (citation.file !== 'src/RefundService.ts' || citation.line !== 4) throw new Error('Unrelated reference');
        trainingExcerpt(project,citation);
        return { project,revision,commit:lease.slot.commit,citation,explanation:reply.answer.text,workspace:lease.slot.workspace };
      } finally { signal.removeEventListener('abort',abort); }
    });
    const { workspace,...proof } = result;
    if (!active() || !projects.allowed({ id:project,revision,workspace },proof.commit)) throw new Error('Stale reference');
    return proof;
  }
  /**
   * S6-17.3d3, S7-13: the live interface check after the person approved starting the application. Its thread gets
   * the browser tools of its run's check tab through the gateway, and nothing else: no computer use.
   */
  async function interfaceCheck(task: InterfaceCheckTask, signal: AbortSignal, job: { workflowId: string }) {
    if (mode !== 'live' || closing || redactor.containsSecret(JSON.stringify(task))) throw new Error('Interface check disabled');
    signal.throwIfAborted();
    const abort = () => { void invoke({ method: 'cancel', threadId: task.threadId }, 4000).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = await invoke({ method: 'interfaceCheck', task }, 300_000, undefined,
        { workflowId: job.workflowId, runId: task.runId, role: 'reviewer', area: 'browser' });
      signal.throwIfAborted();
      if (reply.type !== 'interfaceCheck' || redactor.containsSecret(reply.answer.report)) { abort(); throw new Error('Interface check failed'); }
      return reply.answer;
    } finally { signal.removeEventListener('abort', abort); }
  }
  /** S6-18. No chat, gateway or arbitrary text can be used to request the private mail turn. */
  async function computerMail(task: ComputerMailTask, signal: AbortSignal, authorized: () => boolean) {
    const user = owner(), session = hostSession;
    if (mode !== 'live' || process.platform !== 'darwin' || !user || !session || account.method !== 'chatgpt' ||
        redactor.containsSecret(JSON.stringify(task))) throw new Error('Mail unavailable');
    // Letters the core has already read through the mail server need no program.
    const bundle = task.exchange ? undefined : await computer.usable();
    if (!task.exchange && !bundle || user !== owner() || session !== hostSession) throw new Error('Mail unavailable');
    signal.throwIfAborted();
    const abort = () => { void invoke({ method: 'cancel', threadId: task.threadId }, 4000).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const reply = await invoke({ method: 'computerMail', task, session, ...(bundle && { computer: bundle }) }, 660_000, undefined, undefined, { user, signal, authorized });
      signal.throwIfAborted();
      if (user !== owner() || session !== hostSession || reply.type !== 'computerMail' ||
          redactor.containsSecret(JSON.stringify(reply.answer))) {
        abort();
        throw new Error('Mail check failed');
      }
      return reply.answer;
    } finally { signal.removeEventListener('abort', abort); }
  }
  async function graphAgent(task: GraphAgentTask, signal: AbortSignal, job?: AgentJob & { area?: 'browser' }) {
    // Live graph threads run in the employee's Codex; codex-host seals any
    // thread whose scope does not name one repository without the perimeter flag.
    if (mode === 'smoke' || closing || redactor.containsSecret(JSON.stringify(task))) throw new Error('Graph agent disabled');
    signal.throwIfAborted();
    const abort = () => { void invoke({ method: 'cancel', threadId: task.threadId }, 4000).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      // A recorded test answer is quick; a live Codex gets the time of a run, test runs included (S6-17.3c).
      const reply = await invoke({ method: 'graphAgent', task }, mode === 'live' ? 300_000 : job ? 100_000 : 20_000, undefined, job && {
        workflowId: job.workflowId, runId: job.runId, role: task.role, profileSlot: task.binding?.slot, externalContext: job.external || task.context?.some(row => row.source.external !== 'no'),
        // S7-09: the agent of a browser step gets the browser tools of its run and nothing else.
        ...(job.area && { area: job.area }),
      });
      signal.throwIfAborted();
      if (reply.type !== 'graphAgent' || redactor.containsSecret(reply.answer.report)) { abort(); throw new Error('Graph agent failed'); }
      return reply.answer;
    } finally { signal.removeEventListener('abort', abort); }
  }
  const openReplay: OpenReplay = (runId, threadId, emit, disconnected, workspace) => {
    if (mode !== 'replay' || closing || playback) throw new Error('Replay unavailable');
    const key = { runId, threadId };
    const current = { ...key, emit, disconnected };
    playback = current;
    return {
      async play(resume, onResume) {
        if (closing || playback !== current) throw new Error('Inactive replay');
        const result = await invoke({ method: 'screenPlay', ...key, resume, workspace }, 45_000, resume ? onResume : undefined);
        if (result.type !== 'screenResult' || result.runId !== runId || result.threadId !== threadId) {
          throw new Error('Unconfirmed replay');
        }
        return result.result;
      },
      async interrupt() {
        if (closing || playback !== current) throw new Error('Inactive replay');
        const result = await invoke({ method: 'screenInterrupt', ...key }, 12_000);
        if (result.type === 'fault' && result.code === 'busy') return false;
        if (result.type !== 'ok') throw new Error('Not interrupted');
        return true;
      },
      async end() {
        if (playback !== current) return;
        playback = undefined;
        if (!closing && worker) await invoke({ method: 'screenEnd', ...key }, 6000);
      },
    };
  };
  // Text removed before the last exit goes now, without waiting for a sign-in.
  routes.sweep();
  return { handlers, owner, decided, leaveBranch: terminals.leave, communicationQuestion, accessChanged, sessionId: () => hostSession, checkWatch, status, openReplay, computerStatus: computer.status, interfaceCheck, computerMail, close, rebuild, saveMemory: memory.save, gatewayLost, gatewayBack, workflow, graphAgent, activeSubject, assist, acceptedDraft };
}
