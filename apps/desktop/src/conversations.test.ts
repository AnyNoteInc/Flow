import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { sessionUndoMs, type ChatState } from '@flow/shared';
import type { PastChat } from './agent-memory';
import { chatRoutes } from './conversations';

const owner = 'a'.repeat(64);
let home: string, db: Storage, chat: ChatState, user: string | undefined, online: boolean, signedIn: boolean;
let routes: ReturnType<typeof chatRoutes>;
const forget = vi.fn((thread: string) => { void thread; return Promise.resolve(online); });
const failed = vi.fn();
const titles = new Map<string, string>();
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-sessions-')));
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  user = owner; online = signedIn = true;
  open();
});
afterEach(() => {
  routes.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
  vi.clearAllMocks();
});
function open() {
  chat = { threadId: 'main', generation: 0, busy: false, messages: [], memoryEnabled: true, memoryAvailable: true, route: { kind: 'personal' } };
  routes = chatRoutes(home, chat, { history: db.chats, repo: () => false, targets: () => [], disconnect: vi.fn(), dispatch: vi.fn(),
    workspace: () => 'workspace', runTitle: id => titles.get(id) }, () => user, {
    begin: async (bind?: () => void, reopen?: () => PastChat) => {
      if (chat.busy) throw new Error('Чат занят.');
      bind?.();
      routes.renew();
      chat.generation++;
      const past = reopen?.();
      chat.messages = past?.messages ?? [];
      chat.memoryEnabled = past?.memory ?? true;
      return null;
    },
    forget, failed, containsSecret: text => text.includes('sk-'), redact: text => text.replace('sk-', '***'), ready: () => signedIn,
  });
  routes.renew();
}
function ask(text: string, thread: string) {
  chat.messages = [{ role: 'user', text }];
  routes.record();
  routes.attach(thread);
  return chat.session!;
}
const call = async <T>(name: string, input: object = {}) => await routes.handlers[name as 'chat.open']!({ threadId: 'main', generation: chat.generation, ...input } as never) as T;
const settle = () => vi.advanceTimersByTimeAsync(0);

it('deletes a removed session and its Codex thread only after the time to undo', async () => {
  const id = ask('Возврат для заказа', 'codex-1');
  const { until } = await call<{ until: string }>('chat.remove', { id });
  expect(Date.parse(until) - Date.now()).toBe(sessionUndoMs);
  // The open session gave way to a new one.
  expect(chat.session).not.toBe(id);
  expect(await call('chat.history')).toEqual([]);
  await vi.advanceTimersByTimeAsync(sessionUndoMs - 1000);
  expect(await call('chat.restore', { id })).toMatchObject({ id, title: 'Возврат для заказа' });
  await vi.advanceTimersByTimeAsync(sessionUndoMs * 3);
  expect(await call('chat.history')).toHaveLength(1);
  expect(forget).not.toHaveBeenCalled();
  await call('chat.remove', { id });
  await vi.advanceTimersByTimeAsync(sessionUndoMs + 200);
  expect(forget.mock.calls).toEqual([['codex-1']]);
  expect(db.chats.forgotten()).toEqual([]);
  await expect(call('chat.restore', { id })).rejects.toThrow();
});

it('keeps only the thread identifier until Codex confirms, also across a restart', async () => {
  online = false;
  const id = ask('Личный вопрос', 'codex-1');
  await call('chat.remove', { id });
  await vi.advanceTimersByTimeAsync(sessionUndoMs + 200);
  expect(failed).toHaveBeenCalled();
  expect(() => db.chats.archive(owner, id)).toThrow();
  expect(db.chats.forgotten()).toEqual(['codex-1']);
  routes.close();
  online = true;
  open();
  routes.sweep();
  await settle();
  expect(db.chats.forgotten()).toEqual([]);
});

it('deletes a session removed right before the application was closed', async () => {
  const id = ask('Личный вопрос', 'codex-1');
  await call('chat.remove', { id });
  routes.close();
  await vi.advanceTimersByTimeAsync(sessionUndoMs * 2);
  expect(forget).not.toHaveBeenCalled();
  open();
  routes.sweep();
  await settle();
  expect(forget).toHaveBeenCalledWith('codex-1');
});

it('erases the text from the database files without a sign-in and leaves the thread for later', async () => {
  const words = 'Неповторимая-фраза-разговора';
  const id = ask(words, 'codex-1');
  for (let i = 0; i < 5; i++) routes.record();
  const stored = () => ['runtime.db', 'runtime.db-wal'].some(name => {
    const file = join(home, 'state', name);
    return existsSync(file) && readFileSync(file).includes(words);
  });
  expect(stored()).toBe(true);
  await call('chat.remove', { id });
  routes.close();
  await vi.advanceTimersByTimeAsync(sessionUndoMs * 2);
  signedIn = false;
  open();
  routes.sweep();
  await settle();
  expect(stored()).toBe(false);
  expect(forget).not.toHaveBeenCalled();
  expect(db.chats.forgotten()).toEqual(['codex-1']);
});

it('goes past a thread Codex refuses to delete and tries it again by itself', async () => {
  forget.mockImplementation(thread => Promise.resolve(thread !== 'stuck'));
  for (const thread of ['stuck', 'codex-2']) await call('chat.remove', { id: ask('Вопрос', thread) });
  await vi.advanceTimersByTimeAsync(sessionUndoMs + 200);
  expect(db.chats.forgotten()).toEqual(['stuck']);
  forget.mockImplementation(() => Promise.resolve(online));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(db.chats.forgotten()).toEqual([]);
});

it('keeps a memory choice made without a new message, and does not return to a detached thread', async () => {
  const id = ask('Первая', 'codex-1');
  chat.memoryEnabled = false;
  routes.remember();
  await call('chat.new');
  await call('chat.open', { id });
  expect(chat.memoryEnabled).toBe(false);
  expect(routes.thread()).toBe('codex-1');
  routes.detach();
  await call('chat.new');
  await call('chat.open', { id });
  expect(routes.thread()).toBeUndefined();
  // The detached thread is still deleted with the session.
  await call('chat.remove', { id });
  await vi.advanceTimersByTimeAsync(sessionUndoMs + 200);
  expect(forget).toHaveBeenCalledWith('codex-1');
});

it('reopens a session with its memory choice and refuses another owner, a stale window and a secret title', async () => {
  chat.memoryEnabled = false;
  const id = ask('Первая', 'codex-1');
  await call('chat.new');
  ask('Вторая', 'codex-2');
  await call('chat.open', { id });
  expect(chat).toMatchObject({ session: id, title: 'Первая', memoryEnabled: false, messages: [{ text: 'Первая' }] });
  chat.messages.push({ role: 'assistant', text: 'Ответ' }, { role: 'user', text: 'Дальше' });
  chat.messages[1]!.text = 'Ответ sk-1';
  expect(routes.past()).toEqual({ resume: 'codex-1', history: JSON.stringify([{ role: 'user', text: 'Первая' }, { role: 'assistant', text: 'Ответ ***1' }]) });
  routes.detach();
  expect(routes.past()).not.toHaveProperty('resume');
  expect(await call('chat.update', { id, change: { title: 'Новое имя' } })).toMatchObject({ title: 'Новое имя' });
  expect(chat.title).toBe('Новое имя');
  await expect(call('chat.update', { id, change: { title: 'sk-123' } })).rejects.toThrow('секрет');
  await expect(call('chat.open', { id, generation: 99 })).rejects.toThrow('Чат недоступен.');
  await call('chat.new');
  user = 'b'.repeat(64);
  await expect(call('chat.open', { id })).rejects.toThrow();
  await expect(call('chat.remove', { id })).rejects.toThrow();
});

it('forgets the context usage only when the session goes on in a new Codex thread', async () => {
  const id = ask('Первая', 'codex-1');
  routes.measure({ tokens: 500, window: 1000 });
  routes.record();
  await call('chat.new');
  await call('chat.open', { id });
  expect(chat.context).toEqual({ tokens: 500, window: 1000 });
  routes.attach('codex-1');
  expect(chat.context).toEqual({ tokens: 500, window: 1000 });
  routes.attach('codex-2');
  expect(chat).not.toHaveProperty('context');
});

it('keeps the earlier model when the choice cannot be saved', () => {
  ask('Первая', 'codex-1');
  routes.choose({ model: 'gpt-a' });
  vi.spyOn(db.chats, 'remember').mockImplementationOnce(() => { throw new Error('disk is full'); });
  expect(() => { routes.choose({ model: 'gpt-b' }); }).toThrow('disk is full');
  expect(chat.model).toEqual({ model: 'gpt-a' });
});

it('shows the changes of the runs the open session links to, and of no other working copy', async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' } });
  const repo = join(home, 'workspace', 'repos', 'pay-api'), [linked, other] = [randomUUID(), randomUUID()];
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Start');
  for (const run of [linked, other]) {
    git(repo, 'worktree', 'add', '-q', '-b', 'flow/fix-' + run, join(home, 'workspace', 'worktrees', run));
    writeFileSync(join(home, 'workspace', 'worktrees', run, 'a.txt'), 'two\n');
    titles.set(run, 'Исправление ' + run.slice(0, 4));
  }
  const link = (runId: string) => ({ kind: 'run' as const, id: 'night-errors', version: { revision: 1, digest: 'd'.repeat(64) }, runId });
  chat.messages = [{ role: 'user', text: 'Исправь' }, { role: 'assistant', text: 'Запустил', links: [link(linked), link(randomUUID())] }];
  const changes = await call<{ id: string; files: object[] }[]>('chat.changes');
  expect(changes).toEqual([{ id: linked, title: titles.get(linked), truncated: false,
    files: [{ path: 'a.txt', status: 'modified', binary: false, added: 1, removed: 1 }] }]);
  expect(await call('chat.diff', { copy: linked, path: 'a.txt' })).toEqual({ kind: 'text', text: git(join(home, 'workspace', 'worktrees', linked), 'diff', 'HEAD') });
  await expect(call('chat.diff', { copy: other, path: 'a.txt' })).rejects.toThrow('Рабочая копия недоступна.');
  await expect(call('chat.changes', { generation: chat.generation + 1 })).rejects.toThrow();
});
