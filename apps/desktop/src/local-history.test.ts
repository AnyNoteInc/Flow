import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { requests, type RequestArgs, type RequestChannel } from '@flow/shared';
import { localFolderHandlers } from './local-folders';
import { localHistoryHandlers } from './local-history';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

let base: string, home: string, db: Storage, api: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Анна', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 'Анна', GIT_COMMITTER_EMAIL: 't@t.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-history-')));
  home = join(base, 'flow');
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  api = join(base, 'code', 'api');
  mkdirSync(api, { recursive: true });
  git(api, 'init', '-q', '-b', 'main');
  writeFileSync(join(api, 'main.go'), 'package main\n');
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'Начало');
});
afterEach(() => { db.close(); rmSync(base, { recursive: true, force: true }); });

async function setup(folder = join(base, 'code'), name = 'api') {
  const folders = localFolderHandlers({ db, home, owner: generation => generation === 4 ? 'owner' : undefined, window: () => ({}) as never, user: base,
    dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }) }) as never });
  const handlers = localHistoryHandlers(folders);
  const added = (await folders.handlers['repos.addFolder']({ generation: 4 })).folders[0]!;
  const ref = { generation: 4, folder: added.id, node: added.nodes.find(node => node.name === name)!.id };
  /** As the gateway does: what the window sends and gets passes the schemas. */
  const ask = async <C extends keyof typeof handlers & RequestChannel>(channel: C, more: object = {}) => {
    const args = requests[channel].args.parse([{ ...ref, ...more }]) as RequestArgs<C>;
    return requests[channel].result.parse(await (handlers[channel] as (...args: RequestArgs<C>) => unknown)(...args));
  };
  return { folders: folders.handlers, ask, ref };
}
const value = (answer: unknown) => { const read = answer as { ok: boolean; value?: unknown }; if (!read.ok) throw new Error(JSON.stringify(read)); return read.value; };

it('answers every view of a repository in the live build, by the node and never by a path', async () => {
  const { ask } = await setup();
  const head = git(api, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(api, 'main.go'), 'package api\n');
  expect(value(await ask('repos.log', { skip: 0 }))).toMatchObject({ commits: [{ id: head, subject: 'Начало' }], more: false });
  expect(value(await ask('repos.refs'))).toMatchObject({ branches: [{ name: 'main', current: true }], counted: false });
  expect(value(await ask('repos.refs', { counts: true, query: 'ma' }))).toMatchObject({ counted: true });
  expect(value(await ask('repos.commitFiles', { commit: head }))).toMatchObject({ files: [{ path: 'main.go' }] });
  expect(value(await ask('repos.commitDiff', { commit: head, path: 'main.go' }))).toMatchObject({ kind: 'text' });
  expect(value(await ask('repos.files', { commit: null, dir: '' }))).toMatchObject({ entries: [{ name: 'main.go' }] });
  expect(value(await ask('repos.file', { commit: null, path: 'main.go' }))).toMatchObject({ text: 'package api\n' });
  expect(value(await ask('repos.file', { commit: head, path: 'main.go' }))).toMatchObject({ text: 'package main\n' });
  expect(value(await ask('repos.find', { commit: null, query: 'MAIN' }))).toMatchObject({ files: ['main.go'] });
  expect(value(await ask('repos.change', { path: 'main.go' }))).toMatchObject({ kind: 'text' });
  expect(value(await ask('repos.stats'))).toMatchObject({ commits: 1, authors: [{ name: 'Анна' }] });
  expect(value(await ask('repos.activity'))).toMatchObject({ total: 1 });
  expect(value(await ask('repos.commandHints'))).toEqual({ setup: [], build: [], test: [] });
  // Numbers are counted anew once a commit comes.
  git(api, 'commit', '-q', '--allow-empty', '-m', 'Второй');
  expect(value(await ask('repos.stats'))).toMatchObject({ commits: 2 });
  expect(value(await ask('repos.activity'))).toMatchObject({ total: 2 });
  await expect(ask('repos.log', { skip: 0, generation: 5 })).rejects.toThrow();
  for (const path of ['../x', '/etc/passwd', '.git/config']) expect(requests['repos.file'].args.safeParse([{ generation: 4, folder: crypto.randomUUID(), node: 'a'.repeat(32), commit: null, path }]).success, path).toBe(false);
});

it('says why a view has no answer', async () => {
  const { ask, folders, ref } = await setup();
  expect(await ask('repos.commitFiles', { commit: 'e'.repeat(40) })).toEqual({ ok: false, reason: 'gone' });
  expect(await ask('repos.log', { skip: 0, node: 'a'.repeat(32) })).toEqual({ ok: false, reason: 'missing' });
  // Several folders of the tree at once are answered each; of one view only the last that waits.
  const tree = await Promise.all(Array.from({ length: 6 }, (_, index) => ask('repos.files', { commit: null, dir: index ? 'no' + index : '' })));
  expect(tree.map(answer => answer.ok ? 'ok' : answer.reason)).toEqual(['ok', ...Array(5).fill('gone')]);
  // Its settings changed since it was opened a moment ago: it is checked again, and git may not read outside the folder:
  // the sandbox of macOS stops git itself, elsewhere the check of its settings does.
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside', 'more'), '[user]\nname = x\n');
  git(api, 'config', 'include.path', join(base, 'outside', 'more'));
  expect(await ask('repos.log', { skip: 0 })).toEqual({ ok: false, reason: process.platform === 'darwin' ? 'git' : 'foreign' });
  renameSync(api, api + '-away');
  expect(await ask('repos.log', { skip: 0 })).toEqual({ ok: false, reason: 'missing' });
  await folders['repos.removeFolder']({ generation: 4, folder: ref.folder });
  expect(await ask('repos.log', { skip: 0 })).toEqual({ ok: false, reason: 'missing' });
});

it('keeps Flow\'s folder and the person\'s Codex folder closed in a repository that holds them', async () => {
  git(base, 'init', '-q', '-b', 'main');
  mkdirSync(join(base, '.codex'));
  writeFileSync(join(base, '.codex', 'auth.json'), '{}\n');
  writeFileSync(join(base, '.zshrc'), 'x\n');
  const { ask } = await setup(base, base.split('/').at(-1));
  const names = (value(await ask('repos.files', { commit: null, dir: '' })) as { entries: { name: string }[] }).entries.map(entry => entry.name);
  expect(names).toContain('.zshrc');
  expect(names.filter(name => name === '.codex' || name === 'flow')).toEqual([]);
  expect(await ask('repos.file', { commit: null, path: '.codex/auth.json' })).toEqual({ ok: false, reason: 'gone' });
  expect(await ask('repos.files', { commit: null, dir: 'flow/state' })).toEqual({ ok: false, reason: 'gone' });
});
