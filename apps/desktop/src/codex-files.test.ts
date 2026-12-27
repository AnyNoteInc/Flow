import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryOwnership } from '@flow/config';
import { createRedactor } from '@flow/logging';
import type { CodexFiles, CodexFileText, CodexHits, ProcessMemoryAccount } from '@flow/shared';
import { codexMemoryFiles } from './codex-files';

const user = 'a'.repeat(64), other = 'b'.repeat(64);
let home: string, owner: string | undefined, account: ProcessMemoryAccount, replay: boolean;
const processes = vi.fn(async () => account), open = vi.fn(async () => '');
const redactor = createRedactor();
redactor.protect('contact-control');
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-codex-files-')));
  for (const dir of ['state/codex', 'state/codex-runs', 'state/codex-profile', 'memory']) mkdirSync(join(home, dir), { recursive: true });
  owner = user;
  account = 'ready';
  replay = false;
  processes.mockClear();
  open.mockClear();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
function write(path: string, text: string) {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
}
const invoke = <T>(name: string, input: object = {}) => {
  const handlers = codexMemoryFiles({ home, replay, redactor, owner: () => owner, processes, open }) as Record<string, (input: object) => Promise<T>>;
  return handlers[name]!({ generation: 1, ...input });
};
const files = async () => (await invoke<CodexFiles>('memory.codex.files')).stores.map(({ store, state, files }) => [store, state, files.map(file => file.path)]);
const read = (store: string, path: string) => invoke<CodexFileText>('memory.codex.read', { store, path });

it('shows the notes of Codex as they are, the main ones first, and nothing else of its folder', async () => {
  write('state/codex/memories_v2/memory_summary.md', '# Сводка\nПроект Альфа важнее.\n');
  write('state/codex/memories_v2/rollout_summaries/one.md', 'Проект Бета.\ntoken: contact-control\n');
  write('state/codex/memories/MEMORY.md', 'Старая запись.\n');
  write('state/codex/memories_v2/.git/HEAD.md', 'ref');
  write('state/codex/memories_v2/raw.json', '{}');
  write('state/codex/auth.md', 'секрет');
  symlinkSync(join(home, 'state/codex/auth.md'), join(home, 'state/codex/memories_v2/link.md'));
  symlinkSync(join(home, 'state'), join(home, 'state/codex/memories_v2/state'));
  linkSync(join(home, 'state/codex/auth.md'), join(home, 'state/codex/memories_v2/hard.md'));
  const [chat, runs] = await files();
  expect(runs).toEqual(['processes', 'ready', []]);
  expect(chat!.slice(0, 2)).toEqual(['chat', 'ready']);
  expect([...chat![2]!].sort()).toEqual(['memories/MEMORY.md', 'memories_v2/memory_summary.md', 'memories_v2/rollout_summaries/one.md']);
  expect(chat![2]!.at(-1)).toBe('memories_v2/rollout_summaries/one.md');
  // An empty store starts no second app-server.
  expect(processes).not.toHaveBeenCalled();
  expect(await read('chat', 'memories_v2/memory_summary.md')).toMatchObject({ ok: true, text: '# Сводка\nПроект Альфа важнее.\n' });
  expect(await read('chat', 'memories_v2/rollout_summaries/one.md')).toMatchObject({ ok: true, text: 'Проект Бета.\ntoken: [скрыто]\n' });
  for (const path of ['auth.md', '../codex/auth.md', 'memories_v2/../auth.md', 'memories_v2/link.md', 'memories_v2/hard.md', 'memories_v2/.git/HEAD.md',
    join(home, 'state/codex/auth.md')]) expect(await read('chat', path), path).toEqual({ ok: false, reason: 'gone' });
  expect(await invoke<CodexHits>('memory.codex.search', { text: 'по проекту Альфе' })).toEqual([
    { store: 'chat', path: 'memories_v2/memory_summary.md', line: 2, fragment: 'Проект Альфа важнее.' },
    { store: 'chat', path: 'memories_v2/rollout_summaries/one.md', line: 1, fragment: 'Проект Бета.' }]);
  expect(await invoke('memory.codex.search', { text: '…' })).toEqual([]);
});

it('opens each store only to the account it was kept for', async () => {
  write('state/codex/memories_v2/MEMORY.md', 'Запись чата.');
  write('state/codex-runs/memories_v2/MEMORY.md', 'Запись процесса.');
  memoryOwnership(home, other, true);
  for (const [state, shown] of [['ready', 'ready'], ['signedOut', 'signedOut'], ['pending', 'signedOut'], ['otherAccount', 'otherAccount'],
    ['otherMemory', 'otherAccount'], ['unavailable', 'unavailable']] as const) {
    account = state;
    expect(await files()).toEqual([['chat', 'otherAccount', []], ['processes', shown, shown === 'ready' ? ['memories_v2/MEMORY.md'] : []]]);
  }
  expect(await read('chat', 'memories_v2/MEMORY.md')).toEqual({ ok: false, reason: 'closed' });
  expect(await read('processes', 'memories_v2/MEMORY.md')).toEqual({ ok: false, reason: 'closed' });
  expect(await invoke('memory.codex.search', { text: 'запись' })).toEqual([]);
  await expect(invoke('memory.openFolder', { place: 'chat' })).rejects.toThrow();
  await invoke('memory.openFolder', { place: 'flow' });
  expect(open).toHaveBeenCalledExactlyOnceWith(join(home, 'memory'));
  owner = undefined;
  expect(await files()).toEqual([['chat', 'signedOut', []], ['processes', 'signedOut', []]]);
  await expect(invoke('memory.openFolder', { place: 'flow' })).rejects.toThrow();
});

it('uses the folder of the signed-in fixture in the training profile', async () => {
  replay = true;
  write('state/codex/memories_v2/MEMORY.md', 'Не из учебного профиля.');
  write('state/codex-profile/memory-fixtures/' + user + '/MEMORY.md', 'Учебная запись.');
  expect(await files()).toEqual([['chat', 'ready', ['MEMORY.md']], ['processes', 'ready', []]]);
  expect(await read('chat', 'MEMORY.md')).toMatchObject({ text: 'Учебная запись.' });
});
