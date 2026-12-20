import type { HostMessage, ProcessMemoryAccount } from '@flow/shared';
import type { AgentCommand } from './agent-memory';
import type { Handlers } from './gateway';

interface Options {
  // Only the employee's own Codex has a process profile; replay and smoke never do.
  live: boolean;
  invoke: (command: AgentCommand) => Promise<HostMessage>;
  open: (url: string) => Promise<void>;
  confirm: () => Promise<boolean>;
  audit: (action: 'memory.processes.login' | 'memory.processes.logout' | 'memory.processes.reset') => void;
  online: () => boolean;
}

// S6-14: Codex memory of process runs lives in state/codex-runs. Codex keys
// its sign-in by that folder, so the employee signs in there once more; the
// host uses it only while it is the same account as the chat.
export function processCodexMemory({ live, invoke, open, confirm, audit, online }: Options): Handlers {
  let changing = false;
  async function exclusive<T>(action: () => Promise<T>) {
    if (!live || !online()) throw new Error('Память процессов недоступна.');
    if (changing) throw new Error('Память процессов меняется.');
    changing = true;
    try { return await action(); } finally { changing = false; }
  }
  async function state(): Promise<ProcessMemoryAccount> {
    if (!live || !online()) return 'unavailable';
    const reply = await invoke({ method: 'runsStatus' });
    return reply.type === 'runsAccount' ? reply.state : 'unavailable';
  }
  async function ok(command: AgentCommand) {
    if ((await invoke(command)).type !== 'ok') throw new Error('Не удалось изменить память процессов.');
  }
  return {
    'memory.processes.status': async () => ({ account: await state() }),
    'memory.processes.login': () => exclusive(async () => {
      const reply = await invoke({ method: 'runsLogin' });
      if (reply.type === 'loginUrl') {
        try { await open(reply.url); } catch {
          await invoke({ method: 'runsLogout' });
          throw new Error('Не удалось открыть страницу входа.');
        }
      } else if (reply.type !== 'runsAccount') throw new Error('Не удалось начать вход.');
      audit('memory.processes.login');
      return null;
    }),
    'memory.processes.logout': () => exclusive(async () => {
      await ok({ method: 'runsLogout' });
      audit('memory.processes.logout');
      return null;
    }),
    'memory.processes.reset': () => exclusive(async () => {
      if (!await confirm()) return null;
      await ok({ method: 'runsReset' });
      audit('memory.processes.reset');
      return null;
    }),
  };
}
