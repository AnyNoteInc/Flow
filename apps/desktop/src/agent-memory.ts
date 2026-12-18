import { dialog, shell } from 'electron';
import { chatMemory, memoryFolder } from '@flow/config';
import type { ChatState, HostMessage, HostRequest, SettingsValues } from '@flow/shared';
import type { Handlers } from './gateway';

type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never;
export type AgentCommand = WithoutId<HostRequest>;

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
  generation: () => number;
}

export function manageMemory({ home, smoke, chat, read, rebuild, invoke, publish, online, generation, busy }: Options) {
  let changing = false;
  function resetChat() {
    chat.messages = [];
    chat.busy = false;
    delete chat.error;
    chat.memoryEnabled = chat.memoryAvailable = chatMemory(read(), smoke).enabled;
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

  async function save(patch: SettingsValues, commit: () => void) {
    return exclusive(async () => {
      if (smoke || !online()) throw new Error('Память недоступна для этой учётной записи.');
      const epoch = generation();
      const previous = read();
      const updated = { ...previous, ...patch };
      const enabled = chatMemory(updated).enabled;
      if (!enabled && chat.memoryEnabled && chat.messages.length) {
        await apply({ method: 'memory', threadId: chat.threadId, enabled: false });
        chat.memoryEnabled = false;
        publish();
      }
      if (epoch !== generation() || !online()) throw new Error('Аккаунт изменился.');
      try {
        rebuild(updated);
        commit();
      } catch (error) {
        rebuild(previous);
        throw error;
      }
      chat.memoryAvailable = enabled;
      if (!chat.messages.length || !enabled) chat.memoryEnabled = enabled;
      publish();
    });
  }

  const handlers: Handlers = {
    'chat.new': () => exclusive(async () => {
      if (chat.messages.length) await apply({ method: 'newThread', threadId: chat.threadId });
      resetChat();
    }),
    'memory.codex.openFolder': async () => {
      if (!online()) throw new Error('Папка недоступна.');
      if (await shell.openPath(memoryFolder(home))) throw new Error('Папка недоступна.');
      return null;
    },
    'memory.codex.status': () => ({ enabled: chat.memoryEnabled, available: chat.memoryAvailable && online() }),
    'memory.codex.setForThread': (threadId, enabled) => exclusive(async () => {
      if (threadId !== chat.threadId || !chat.memoryAvailable || !online()) throw new Error('Память отключена.');
      const epoch = generation();
      if (chat.messages.length) await apply({ method: 'memory', threadId, enabled });
      if (epoch !== generation() || !online()) throw new Error('Аккаунт изменился.');
      chat.memoryEnabled = enabled;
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
      resetChat();
    }),
  };
  return { handlers, save, resetChat, changing: () => changing,
    forChat() {
      const memory = chatMemory(read(), smoke);
      if (chat.memoryEnabled && (!memory.enabled || !online())) throw new Error('Память профиля недоступна.');
      return { ...memory, enabled: chat.memoryEnabled };
    } };
}
