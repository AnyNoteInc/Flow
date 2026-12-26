import { randomUUID } from 'node:crypto';
import type { ProjectWorkspaces } from './project-workspaces';
import { prepareQuestionProject, readCitation, trainingExcerpt } from '@flow/config';
import { runWorkingCopy, workingChanges, workingDiff } from '@flow/engine';
import type { Storage } from '@flow/db';
import { sameRevision, sampleQuestion, sessionUndoMs, type ChatRoute, type ChatRouteOption, type ChatState, type ContextUsage, type SessionModel, type WorkspaceLocation } from '@flow/shared';
import type { PastChat } from './agent-memory';
import type { Handlers } from './gateway';

type Destination = Extract<ChatRoute, { kind: 'process' }>;
export interface BranchChat {
  id: string; title: string; perimeter: boolean;
  code: { branch: string; repository: string; workspace: WorkspaceLocation; name: string; closed: string[] };
}
export interface ChatServices {
  history: Storage['chats'];
  projects?: ProjectWorkspaces;
  targets: () => ChatRouteOption[];
  repo: () => boolean;
  /** Without this only the training routes are available. */
  kinds?: readonly ChatRoute['kind'][];
  /** Names a live chat with tools may use: connections, their projects and repositories, as JSON. */
  facts?: () => string | undefined;
  disconnect: () => void;
  /** Where runs keep their working copies, and what a run is called; a run Flow does not know has no changes to show. */
  workspace?: () => WorkspaceLocation;
  runTitle?: (id: string) => string | undefined;
  /** S7-11: a branch of the person's repository, for a session in it: its names and whether its code stays inside the perimeter. */
  branchRoute?: (id: string) => { name: string; repository: string; perimeter: boolean } | undefined;
  branch?: (id: string) => Promise<BranchChat | undefined>;
  dispatch: (route: Destination, id: string, current: () => string | undefined) => string | undefined;
}
interface ChatPorts {
  begin: (bind?: () => void, reopen?: () => PastChat) => Promise<null>;
  /** Deletes one Codex thread. False when Codex could not confirm it. */
  forget: (thread: string) => Promise<boolean>;
  containsSecret: (text: string) => boolean;
  /** Hides secrets the store has learned since the message was written. */
  redact: (text: string) => string;
  /** Codex is signed in and can delete threads. */
  ready: () => boolean;
  /** A thread of a removed session is still there; the next start tries again. */
  failed: () => void;
  /** The chat now writes to another saved session (S7-06: its terminals end). */
  switched?: () => void;
}
export function chatRoutes(home: string, chat: ChatState, services: ChatServices | undefined,
  owner: () => string | undefined, { begin, forget, containsSecret, redact, ready, failed, switched }: ChatPorts) {
  let conversation: string = randomUUID();
  // The Codex thread this session continues once the host no longer holds it.
  let thread: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let sweeping = false;
  let again = false;
  let delay = 60_000;
  let closed = false;
  function context({ threadId, generation }: Pick<ChatState, 'threadId' | 'generation'>) {
    const user = owner();
    if (!user || !services || threadId !== chat.threadId || generation !== chat.generation)
      throw new Error('Чат недоступен.');
    return { ...services, user };
  }
  function readable(route?: ChatRoute, commit?: string) {
    if (!route || !services) return false;
    if (route.kind !== 'question') return true;
    return route.project ? !!services.projects?.allowed(route.project, commit) : !commit && services.repo();
  }
  function sameBranch(route: Extract<ChatRoute, { kind: 'branch' }>) {
    const found = services?.branchRoute?.(route.branch);
    return !!found && found.name === route.name && found.repository === route.repository;
  }
  /** S8-07: sessions about processes, observations and MCP servers go on in the one chat, which has all of these tools. */
  const current = (route: ChatRoute): ChatRoute =>
    services?.kinds && !services.kinds.includes(route.kind) && ['design', 'watch', 'mcp'].includes(route.kind) ? { kind: 'personal' } : route;
  /** The route a new session starts with: the last one, unless it named a branch that is gone. */
  function remembered(user: string) {
    const route = current(services!.history.route(user));
    return route.kind === 'branch' && !sameBranch(route) ? services!.history.bind(user, { kind: 'personal' }) : route;
  }
  function requireTarget(route: ChatRoute) {
    if (services?.kinds ? !services.kinds.includes(route.kind) : route.kind === 'mcp') throw new Error('Unavailable route');
    if (route.kind === 'question' && !readable(route)) throw new Error('Project disabled');
    if (route.kind === 'branch' && !sameBranch(route)) throw new Error('Unknown branch');
    if (route.kind === 'process' && !services?.targets().some(t => t.id === route.id && sameRevision(t.version, route.version)))
      throw new Error('Версия процесса недоступна.');
  }
  function show(id: string, title?: string) {
    chat.session = conversation = id;
    delete chat.external;
    if (title === undefined) delete chat.title;
    else chat.title = title;
    switched?.();
  }
  function renew() {
    thread = undefined;
    delete chat.model;
    delete chat.context;
    show(randomUUID());
  }
  function reset(user?: string) {
    chat.epoch = (chat.epoch ?? 0) + 1;
    services?.disconnect();
    renew();
    delete chat.route;
    if (user && services) chat.route = remembered(user);
  }
  function record() {
    const user = owner();
    if (services && user && chat.route && chat.messages.length)
      chat.title = services.history.store(user, conversation, chat.route, chat.messages, settings()).title;
  }
  const settings = () => ({ memory: chat.memoryEnabled, external: !!chat.external, model: chat.model, context: chat.context });
  /** The model of the next message. The caller has checked it against the list of Codex. */
  function choose(model: SessionModel) {
    const previous = chat.model;
    chat.model = model;
    try { remember(); }
    catch (error) {
      if (previous) chat.model = previous;
      else delete chat.model;
      throw error;
    }
  }
  function measure(usage: ContextUsage) { chat.context = usage; }
  /** Codex opened a thread for this session. */
  function attach(id: string) {
    if (!services || !owner() || !chat.messages.length) return;
    // A new thread starts empty, whatever the earlier one held.
    if (id !== thread) delete chat.context;
    services.history.attach(conversation, id);
    thread = id;
  }
  /** After an unconfirmed stop the old thread may still be running: the next message gets a new one. */
  function detach() {
    if (thread) services?.history.detach(thread);
    thread = undefined;
  }
  function remember() {
    const user = owner();
    if (services && user) services.history.remember(user, conversation, settings());
  }
  /** What the host needs to continue the session. The history helps only when the thread is gone. */
  function past() {
    const history: { role: string; text: string }[] = [];
    let size = 0;
    for (const { role, text } of chat.messages.slice(0, -1).reverse()) {
      const row = { role, text: redact(text.slice(0, 4000)) };
      size += JSON.stringify(row).length + 1;
      if (size > 12_000) break;
      history.unshift(row);
    }
    return { ...(thread && { resume: thread }), ...(history.length && { history: JSON.stringify(history) }) };
  }
  // Removed sessions go for good when the time to undo is over, signed in or not. Codex deletes its threads
  // as soon as it can; until then only their identifiers stay.
  async function clean() {
    const { history } = services!;
    let next = history.purge(Date.now() - sessionUndoMs) ? sessionUndoMs + 100 : 0;
    let refused = false;
    if (ready()) for (const id of history.forgotten()) {
      const done = await forget(id).catch(() => false);
      if (closed) return;
      if (done) history.forgot(id);
      else refused = true;
    }
    if (refused) {
      failed();
      next = next ? Math.min(next, delay) : delay;
      delay = Math.min(delay * 2, 3_600_000);
    } else delay = 60_000;
    if (next) timer = setTimeout(sweep, next);
  }
  function sweep() {
    if (closed || !services) return;
    if (sweeping) { again = true; return; }
    clearTimeout(timer);
    sweeping = true;
    void clean().catch(() => { if (!closed) failed(); }).finally(() => {
      sweeping = false;
      if (again) { again = false; sweep(); }
    });
  }
  function close() {
    closed = true;
    clearTimeout(timer);
  }
  function openable(id: string) {
    const { history, user } = context(chat);
    const saved = history.archive(user, id);
    const past = { ...saved, route: current(saved.route) };
    if (services?.kinds && !services.kinds.includes(past.route.kind) || !readable(past.route) ||
        past.messages.some(message => !readable(past.route, message.commit))) throw new Error('Session unavailable');
    return past;
  }
  function dispatch(route: Destination, requestId: string | undefined, text: string) {
    if (!requestId) throw new Error('Missing message identity');
    const { history, user, dispatch } = context(chat);
    requireTarget(route);
    const { id, fresh } = history.reserve(user, conversation, requestId, route, text);
    if (!fresh) return;
    try {
      if (dispatch(route, id, () => owner() === user ? user : undefined) !== id) throw new Error('Message was not dispatched');
    } catch (error) { history.abandon(id); throw error; }
    delete chat.error;
    chat.messages = [...chat.messages.slice(-98), { role: 'user', text }, {
      role: 'assistant', text: 'Сообщение передано в процесс. Здесь появятся шаги прогона.',
      links: [{ ...route, kind: 'run', runId: id }],
    }];
    record();
    return true;
  }
  function question(text: string) {
    context(chat);
    if (chat.route?.kind !== 'question' || chat.route.project || !services?.repo() || text !== sampleQuestion) throw new Error('Запись не найдена.');
    prepareQuestionProject(home);
    return randomUUID();
  }
  const handlers: Handlers = {
    'chat.new': () => begin(() => {
      const user = owner();
      if (user && services) chat.route = remembered(user);
    }),
    'chat.targets': () => owner() ? services?.targets() ?? [] : [],
    'chat.route': async input => {
      const { user, history } = context(input);
      requireTarget(input.route);
      // A model chosen before the first message belongs to the session that is about to begin.
      const model = chat.messages.length ? undefined : chat.model;
      await begin(() => {
        if (user !== context(input).user) throw new Error('Аккаунт изменился.');
        requireTarget(input.route);
        chat.route = history.bind(user, input.route);
      });
      if (owner() !== user) throw new Error('Аккаунт изменился.');
      if (model) chat.model = model;
      return chat;
    },
    'chat.history': input => {
      const { history, user } = context(input);
      return history.list(user, { query: input.query, archived: input.archived }).filter(item => readable(item.route))
        .map(item => ({ ...item, route: current(item.route) }));
    },
    'chat.open': async input => {
      const { user } = context(input);
      if (input.id === conversation) return chat;
      openable(input.id);
      await begin(() => {
        if (user !== context(input).user) throw new Error('Аккаунт изменился.');
        openable(input.id);
      }, () => {
        const past = openable(input.id);
        const { memory, external, thread: last, model, context: usage } = services!.history.continuation(user, input.id);
        chat.route = past.route;
        show(input.id, past.title);
        thread = last;
        if (external) chat.external = true;
        if (model) chat.model = model;
        if (usage) chat.context = usage;
        return { messages: past.messages, memory };
      });
      return chat;
    },
    'chat.update': input => {
      const { history, user } = context(input);
      if (input.change.title && containsSecret(input.change.title)) throw new Error('Возможные секретные данные.');
      const item = history.update(user, input.id, input.change);
      if (input.id === conversation) chat.title = item.title;
      return item;
    },
    'chat.remove': async input => {
      const { history, user } = context(input);
      history.archive(user, input.id);
      // The open session gives way to a new one; begin() refuses while Codex is answering.
      if (input.id === conversation) await begin();
      if (owner() !== user) throw new Error('Аккаунт изменился.');
      const at = history.remove(user, input.id);
      sweep();
      return { until: new Date(at + sessionUndoMs).toISOString() };
    },
    'chat.restore': input => {
      const { history, user } = context(input);
      return history.restore(user, input.id);
    },
    'chat.archive': input => {
      const { history, user } = context(input);
      const archive = history.archive(user, input.id);
      if (!readable(archive.route) || archive.messages.some(message => !readable(archive.route, message.commit)))
        throw new Error('Archived project unavailable');
      return archive;
    },
    'chat.changes': async input => {
      const { found, current } = await copies(input);
      const result = [];
      for (const { id, title, copy } of found) result.push({ id, title, ...await workingChanges(copy) });
      if (!current()) throw new Error('Чат недоступен.');
      return result;
    },
    'chat.diff': async input => {
      const { found, current } = await copies(input);
      const copy = found.find(item => item.id === input.copy)?.copy;
      if (!copy) throw new Error('Рабочая копия недоступна.');
      const diff = await workingDiff(copy, input.path);
      if (!current()) throw new Error('Чат недоступен.');
      return diff;
    },
    'chat.excerpt': input => {
      const { history, user } = context(input);
      const view = input.archive ? history.archive(user, input.archive) : chat;
      const { file, line } = input.citation;
      if (view.route?.kind !== 'question' || !!view.route.project !== !!input.commit ||
          !readable(view.route, input.commit) || !view.messages.some(message =>
            message.role === 'assistant' && message.commit === input.commit &&
            message.references?.some(ref => ref.file === file && ref.line === line))) throw new Error('Unverified reference');
      return view.route.project ? trainingExcerpt(view.route.project.id, input.citation) : readCitation(home, input.citation);
    },
  };
  /** The working copies of the open session: for now the worktrees of the runs its messages link to (S7-05). */
  async function copies(input: Pick<ChatState, 'threadId' | 'generation'>) {
    const current = () => input.threadId === chat.threadId && input.generation === chat.generation && !!services?.workspace && !!owner();
    if (!current()) throw new Error('Чат недоступен.');
    const runs = [...new Set(chat.messages.flatMap(message => message.links ?? []).flatMap(link => link.kind === 'run' ? [link.runId] : []))].slice(-12);
    const found = [];
    // A session in a branch works in the branch's own copy: it comes first.
    const branch = chat.route?.kind === 'branch' ? await services!.branch?.(chat.route.branch) : undefined;
    const own = branch && await runWorkingCopy(home, services!.workspace!(), branch.id);
    if (own) found.push({ id: branch.id, title: branch.title.slice(0, 200), copy: own });
    for (const id of runs) {
      const title = services!.runTitle?.(id);
      const copy = title ? await runWorkingCopy(home, services!.workspace!(), id) : undefined;
      if (copy) found.push({ id, title: title!.slice(0, 200), copy });
    }
    if (!current()) throw new Error('Чат недоступен.');
    return { found, current };
  }
  function claimWatch(request: string | undefined, text: string) {
    const { user, history } = context(chat);
    if (!request) throw new Error('No message identity');
    return history.claimWatch(user, conversation, request, text);
  }
  return { handlers, readable, record, renew, reset, dispatch, question, claimWatch, attach, detach, past, remember, choose, measure, copies, thread: () => thread, sweep, close };
}
