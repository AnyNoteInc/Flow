import { randomUUID } from 'node:crypto';
import type { ProjectWorkspaces } from './project-workspaces';
import { prepareQuestionProject, readCitation, trainingExcerpt } from '@flow/config';
import type { Storage } from '@flow/db';
import { sameRevision, sampleQuestion, type ChatRoute, type ChatRouteOption, type ChatState } from '@flow/shared';
import type { Handlers } from './gateway';

type Destination = Extract<ChatRoute, { kind: 'process' }>;
export interface ChatServices {
  history: Storage['chats'];
  projects?: ProjectWorkspaces;
  targets: () => ChatRouteOption[];
  repo: () => boolean;
  /** Without this only the training routes are available. */
  kinds?: readonly ChatRoute['kind'][];
  /** Read once at the first personal turn, after checking the current account. */
  personalMcp?: (owner: string) => boolean;
  /** Names a live chat with tools may use: connections, their projects and repositories, as JSON. */
  facts?: () => string | undefined;
  disconnect: () => void;
  dispatch: (route: Destination, id: string, current: () => string | undefined) => string | undefined;
}
export function chatRoutes(home: string, chat: ChatState, services: ChatServices | undefined,
  owner: () => string | undefined, begin: (bind?: () => void) => Promise<null>) {
  let conversation: string = randomUUID();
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
  function requireTarget(route: ChatRoute) {
    if (services?.kinds ? !services.kinds.includes(route.kind) : route.kind === 'mcp') throw new Error('Unavailable route');
    if (route.kind === 'question' && !readable(route)) throw new Error('Project disabled');
    if (route.kind === 'process' && !services?.targets().some(t => t.id === route.id && sameRevision(t.version, route.version)))
      throw new Error('Версия процесса недоступна.');
  }
  function renew() { conversation = randomUUID(); }
  function reset(user?: string) {
    services?.disconnect();
    renew();
    delete chat.route;
    if (user && services) chat.route = services.history.route(user);
  }
  function record() {
    const user = owner();
    if (services && user && chat.route && chat.messages.length)
      services.history.store(user, conversation, chat.route, chat.messages);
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
    'chat.new': () => begin(),
    'chat.targets': () => owner() ? services?.targets() ?? [] : [],
    'chat.route': async input => {
      const { user, history } = context(input);
      requireTarget(input.route);
      await begin(() => {
        if (user !== context(input).user) throw new Error('Аккаунт изменился.');
        requireTarget(input.route);
        chat.route = history.bind(user, input.route);
      });
      if (owner() !== user) throw new Error('Аккаунт изменился.');
      return chat;
    },
    'chat.history': input => {
      const { history, user } = context(input);
      return history.list(user).filter(item => readable(item.route));
    },
    'chat.archive': input => {
      const { history, user } = context(input);
      const archive = history.archive(user, input.id);
      if (!readable(archive.route) || archive.messages.some(message => !readable(archive.route, message.commit)))
        throw new Error('Archived project unavailable');
      return archive;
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
  function claimWatch(request: string | undefined, text: string) {
    const { user, history } = context(chat);
    if (!request) throw new Error('No message identity');
    return history.claimWatch(user, conversation, request, text);
  }
  return { handlers, readable, record, renew, reset, dispatch, question, claimWatch };
}
