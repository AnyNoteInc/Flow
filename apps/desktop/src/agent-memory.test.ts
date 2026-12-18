import { expect, it, vi } from 'vitest';
import { manageMemory } from './agent-memory';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showMessageBox: confirm }, shell: {} }));

function controller() {
  const invoke = vi.fn(async () => ({ id: 'r', type: 'ok' as const }));
  let generation = 0;
  const chat = { threadId: 'main', generation, busy: false, memoryEnabled: true, memoryAvailable: true,
    messages: [{ role: 'user' as const, text: 'hello' }] };
  const rebuild = vi.fn();
  const memory = manageMemory({ home: '', smoke: false, chat, read: () => ({ memoryEnabled: true }),
    invoke, rebuild, generation: () => generation, online: () => true, publish: vi.fn() });
  return { memory, chat, invoke, rebuild, changeUser() { generation++; } };
}

it('discards a destructive confirmation from an earlier session', async () => {
  const { memory, invoke, changeUser } = controller();
  confirm.mockImplementationOnce(async () => { changeUser(); return { response: 1 }; });
  await memory.handlers['memory.codex.reset']?.();
  expect(invoke).not.toHaveBeenCalled();
  expect(memory.changing()).toBe(false);
});

it('resets only after deliberate approval, and clears the current chat', async () => {
  const { memory, chat, invoke } = controller();
  confirm.mockResolvedValueOnce({ response: 1 });
  await memory.handlers['memory.codex.reset']?.();
  expect(invoke).toHaveBeenCalledWith({ method: 'memoryReset' });
  expect(chat.messages).toEqual([]);
});

it('reverts the generated profile if the settings store cannot commit', async () => {
  const { memory, rebuild } = controller();
  await expect(memory.save({ memoryMinRemaining: 20 }, () => { throw new Error('storage failed'); })).rejects.toThrow();
  expect(rebuild).toHaveBeenLastCalledWith({ memoryEnabled: true });
});

it('restores host and UI state after a failed import without re-enabling a different session', async () => {
  for (const changed of [false, true]) {
    const { memory, chat, invoke, changeUser } = controller();
    await expect(memory.save({ memoryEnabled: false }, async () => {
      if (changed) changeUser();
      throw new Error('resize failed');
    })).rejects.toThrow('resize failed');
    expect(invoke).toHaveBeenNthCalledWith(1, { method: 'memory', threadId: 'main', enabled: false });
    expect(invoke).toHaveBeenCalledTimes(changed ? 1 : 2);
    if (!changed) {
      expect(invoke).toHaveBeenLastCalledWith({ method: 'memory', threadId: 'main', enabled: true });
      expect(chat.memoryEnabled).toBe(true);
      expect(await memory.handlers['memory.codex.status']!()).toEqual({ enabled: true, available: true });
    }
  }
});
it('reports a failed host rollback instead of pretending memory is still enabled', async () => {
  const { memory, chat, invoke } = controller();
  await expect(memory.save({ memoryEnabled: false }, () => {
    invoke.mockRejectedValueOnce(new Error('host failed'));
    throw new Error('cannot commit');
  })).rejects.toThrow();
  expect(chat).toMatchObject({ memoryEnabled: false, error: 'memorySync' });
});
