import { dialog, shell } from 'electron';
import { chatMemory, memoryFolder } from '@flow/config';
import type { ChatState, HostMessage, HostRequest, SettingsValues } from '@flow/shared';
import type { Handlers } from './gateway';

type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never;
export type AgentCommand = WithoutId<HostRequest>;

export type PastChat = { messages: ChatState['messages']; memory: boolean };

interface Options {
  home: string;
  smoke: boolean;
  chat: ChatState;
  read: () => SettingsValues;
  rebuild: (memory: SettingsValues) => void;
  invoke: (command: AgentCommand) => Promise<HostMessage>;
  publish: () => void;
  online: () => boolean;
  busy?: () => boolean;
  renewed?: () => void;
  fixtureOwner?: () => string;
  generation: () => number;
  /** The Codex thread of the open session, and a way to keep its memory choice. */
  thread?: () => string | undefined;
  remember?: () => void;
}

export function manageMemory({ home, smoke, chat, read, rebuild, invoke, publish, online, generation, busy, renewed, fixtureOwner, thread, remember }: Options) {
  let changing = false;
  // A session that holds pages, letters or answers of servers is never remembered (S8-07).
  const personal = () => !chat.external && (!chat.route || chat.route.kind === 'personal');
  function resetChat(past?: PastChat) {
    chat.messages = past?.messages ?? [];
    chat.busy = false;
    delete chat.error;
    chat.memoryAvailable = personal() && chatMemory(read(), smoke).enabled;
    // A reopened session keeps the memory choice it was left with.
    chat.memoryEnabled = chat.memoryAvailable && past?.memory !== false;
    publish();
  }

  async function exclusive(action: () => Promise<void>) {
    if (changing || chat.busy || busy?.()) throw new Error('Чат занят.');
    changing = true;
    try {
      await action();
      return null;
    } finally { changing = false; }
  }

  async function apply(command: AgentCommand) {
    if ((await invoke(command)).type !== 'ok') throw new Error('Не удалось изменить режим чата.');
  }

  async function save(patch: SettingsValues, commit: () => void | Promise<void>) {
    return exclusive(async () => {
      if (smoke || !online()) throw new Error('Память недоступна для этой учётной записи.');
      const epoch = generation();
      const previous = read();
      const updated = { ...previous, ...patch };
      const enabled = personal() && chatMemory(updated).enabled;
      const threadId = chat.threadId;
      const current = () => epoch === generation() && chat.threadId === threadId && online();
      let disabled = false;
      try {
        if (!enabled && chat.memoryEnabled && chat.messages.length) {
          await apply({ method: 'memory', threadId, enabled: false, thread: thread?.() });
          disabled = true;
        }
        if (!current()) throw new Error('Аккаунт изменился.');
        rebuild(updated);
        await commit();
      } catch (error) {
        if (current()) {
          try { rebuild(previous); }
          finally {
            if (disabled && current()) {
              try { await apply({ method: 'memory', threadId, enabled: true, thread: thread?.() }); }
              catch {
                if (current()) {
                  chat.memoryEnabled = false;
                  chat.error = 'memorySync';
                  publish();
                }
              }
            }
          }
        }
        throw error;
      }
      if (!current()) return;

      chat.memoryAvailable = enabled;
      if (!chat.messages.length || !enabled) chat.memoryEnabled = enabled;
      remember?.();
      publish();
    });
  }

  /** Starts a new chat, or continues the one `reopen` returns. */
  function startChat(beforeReset?: () => void, reopen?: () => PastChat) {
    return exclusive(async () => {
      const epoch = generation();
      if (chat.messages.length) await apply({ method: 'newThread', threadId: chat.threadId });
      if (epoch !== generation()) throw new Error('Аккаунт изменился.');
      beforeReset?.();
      renewed?.();
      resetChat(reopen?.());
    });
  }
  const handlers: Handlers = {
    'chat.new': () => startChat(),
    'memory.codex.openFolder': async () => {
      if (!online()) throw new Error('Папка недоступна.');
      if (await shell.openPath(memoryFolder(home, fixtureOwner?.()))) throw new Error('Папка недоступна.');
      return null;
    },
    'memory.codex.status': () => ({ enabled: chat.memoryEnabled, available: chat.memoryAvailable && online() }),
    'memory.codex.setForThread': (threadId, enabled) => exclusive(async () => {
      if (threadId !== chat.threadId || !chat.memoryAvailable || !online()) throw new Error('Память отключена.');
      const epoch = generation();
      if (chat.messages.length) await apply({ method: 'memory', threadId, enabled, thread: thread?.() });
      if (epoch !== generation() || !online()) throw new Error('Аккаунт изменился.');
      chat.memoryEnabled = enabled;
      remember?.();
      publish();
    }),
    'memory.codex.reset': () => exclusive(async () => {
      if (smoke || !online()) throw new Error('Сброс недоступен.');
      const epoch = generation();
      const { response } = await dialog.showMessageBox({
        type: 'warning', message: 'Сбросить память Codex в «Потоке»?',
        detail: 'Все сохранённые воспоминания в профиле «Потока» будут удалены. Текущий чат закроется. Отменить это действие нельзя.',
        buttons: ['Отмена', 'Сбросить память'], defaultId: 0, cancelId: 0,
      });
      if (response !== 1 || epoch !== generation() || !online()) return;
      await apply({ method: 'memoryReset' });
      if (epoch !== generation()) throw new Error('Аккаунт изменился.');
      renewed?.();
      resetChat();
    }),
  };
  return { handlers, save, resetChat, startChat, changing: () => changing,
    forChat() {
      const memory = chatMemory(read(), smoke);
      if (chat.memoryEnabled && (!memory.enabled || !online())) throw new Error('Память профиля недоступна.');
      return { ...memory, enabled: personal() && chat.memoryEnabled };
    } };
}
