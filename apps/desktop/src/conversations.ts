import { randomUUID } from 'node:crypto';
import { prepareQuestionProject, readCitation } from '@flow/config';
import type { Storage } from '@flow/db';
import { sameRevision, sampleQuestion, type ChatRoute, type ChatRouteOption, type ChatState } from '@flow/shared';
import type { Handlers } from './gateway';

type Destination = Extract<ChatRoute, { kind: 'process' }>;
export interface ChatServices {
  history: Storage['chats'];
  targets: () => ChatRouteOption[];
  repo: () => boolean;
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
  function requireTarget(route: ChatRoute) {
    if (route.kind === 'question' && !services?.repo()) throw new Error('Project disabled');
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
    if (!services?.repo() || text !== sampleQuestion) throw new Error('Запись не найдена.');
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
      return history.list(user);
    },
    'chat.archive': input => {
      const { history, user } = context(input);
      return history.archive(user, input.id);
    },
    'chat.excerpt': input => {
      context(input);
      if (!services?.repo()) throw new Error('Project disabled');
      return readCitation(home, input.citation);
    },
  };
  function claimWatch(request: string | undefined, text: string) {
    const { user, history } = context(chat);
    if (!request) throw new Error('No message identity');
    return history.claimWatch(user, conversation, request, text);
  }
  return { handlers, record, renew, reset, dispatch, question, claimWatch };
}
