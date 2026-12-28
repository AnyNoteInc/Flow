import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { refusedFolder, localFolderHandlers } from './local-folders';
import { processScope } from './repositories';

// Real git in a sandbox: a busy computer needs more than the usual five seconds.
vi.setConfig({ testTimeout: 30_000 });

let base: string, home: string, db: Storage, picked: string[] | undefined, asked: { defaultPath?: string }[], signedIn: boolean;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
function repository(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path, env });
  writeFileSync(join(path, 'main.go'), 'package main\n');
  execFileSync('git', ['add', '.'], { cwd: path, env });
  execFileSync('git', ['commit', '-q', '-m', 'Начало'], { cwd: path, env });
}
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-folders-')));
  home = join(base, 'flow');
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  picked = undefined;
  asked = [];
  signedIn = true;
});
afterEach(() => { db.close(); rmSync(base, { recursive: true, force: true }); });
function service(meanwhile = () => {}) {
  const window = {} as never;
  return localFolderHandlers({
    db, home, owner: generation => signedIn && generation === 4 ? 'owner' : undefined, window: () => window, user: base,
    dialog: () => ({ showOpenDialog: async (_window: unknown, options: { defaultPath?: string }) => {
      asked.push(options);
      meanwhile();
      return picked ? { canceled: false, filePaths: picked } : { canceled: true, filePaths: [] };
    } }) as never,
  });
}
const handlers = () => service().handlers;

it('adds a folder only from the system window and shows its repositories as a tree', async () => {
  const code = join(base, 'code');
  repository(join(code, 'team', 'api'));
  const h = handlers();
  await expect(h['repos.addFolder']({ generation: 1 })).rejects.toThrow();
  expect(await h['repos.addFolder']({ generation: 4 })).toEqual({ folders: [] });
  picked = [code];
  const added = await h['repos.addFolder']({ generation: 4 });
  expect(added.added).toBeDefined();
  const [folder] = added.folders;
  expect(folder).toMatchObject({ name: 'code', place: '~/code', state: 'ready', repositories: 1 });
  expect(folder!.nodes.map(node => [node.name, node.kind])).toEqual([['code', 'folder'], ['team', 'folder'], ['api', 'repository']]);
  // The path stays in the core: nothing the interface gets holds it.
  expect(JSON.stringify(added)).not.toContain(base);
  expect((await h['repos.addFolder']({ generation: 4 })).refused).toBe('duplicate');
  const api = folder!.nodes.find(node => node.name === 'api')!;
  expect(await h['repos.local']({ generation: 4, folder: folder!.id, node: api.id }))
    .toMatchObject({ state: 'ready', branch: 'main', place: '~/code/team/api' });
  const team = folder!.nodes.find(node => node.name === 'team')!;
  expect(await h['repos.local']({ generation: 4, folder: folder!.id, node: team.id })).toMatchObject({ state: 'unavailable', reason: 'missing' });
  expect(await h['repos.local']({ generation: 4, folder: folder!.id, node: 'f'.repeat(32) })).toMatchObject({ state: 'unavailable' });
  // A new repository shows after a new walk.
  repository(join(code, 'web'));
  expect((await h['repos.folders']({ generation: 4 })).folders[0]!.repositories).toBe(1);
  expect((await h['repos.scanFolder']({ generation: 4, folder: folder!.id })).folders[0]!.repositories).toBe(2);
  // Nothing of the folder reaches Codex: no process scope names it.
  expect(processScope(db, 'daily')).toEqual({ code: false, reason: 'none' });
  expect((await h['repos.removeFolder']({ generation: 4, folder: folder!.id })).folders).toEqual([]);
});

it('refuses the disk, system folders and Flow\'s own, and stops walking a folder something else took the place of', async () => {
  expect(refusedFolder('/', home)).toBe('system');
  expect(refusedFolder('/Users', home)).toBe('system');
  expect(refusedFolder('/usr/local/src', home)).toBe('system');
  expect(refusedFolder(join(home, 'workspace'), home)).toBe('flow');
  expect(refusedFolder(join(base, 'code'), home)).toBeUndefined();
  const h = handlers();
  picked = [home];
  expect((await h['repos.addFolder']({ generation: 4 })).refused).toBe('flow');
  picked = [join(base, 'nothing')];
  expect((await h['repos.addFolder']({ generation: 4 })).refused).toBe('unreadable');
  // A link the window gave: the real folder is kept, and Flow's folder inside the picked one is not walked.
  const code = join(base, 'code');
  repository(join(code, 'api'));
  symlinkSync(code, join(base, 'alias'));
  picked = [join(base, 'alias')];
  const { folders: [folder] } = await h['repos.addFolder']({ generation: 4 });
  expect(folder).toMatchObject({ name: 'code', state: 'ready' });
  // The folder was moved away and a link put in its place: it is shown as missing and not walked through the link.
  renameSync(code, join(base, 'moved'));
  symlinkSync(join(base, 'moved'), code);
  expect((await h['repos.folders']({ generation: 4 })).folders[0]).toMatchObject({ state: 'missing', nodes: [] });
  const api = folder!.nodes.find(node => node.name === 'api')!;
  expect(await h['repos.local']({ generation: 4, folder: folder!.id, node: api.id })).toMatchObject({ state: 'unavailable', reason: 'missing' });
});

it('refuses the home folder\'s Library and hidden folders, does not walk Library and inspects few repositories at once', async () => {
  for (const path of [join(base, 'Library'), join(base, 'Library', 'Mobile Documents'), join(base, '.codex'), join(base, '.ssh', 'keys')])
    expect(refusedFolder(path, home, base), path).toBe('system');
  expect(refusedFolder(base, home, base)).toBeUndefined();
  expect(refusedFolder(join(base, 'Projects'), home, base)).toBeUndefined();
  repository(join(base, 'Library', 'Containers', 'app'));
  repository(join(base, 'Projects', 'api'));
  const h = handlers();
  picked = [base];
  const added = await h['repos.addFolder']({ generation: 4 });
  const folder = added.folders[0]!;
  expect(folder.nodes.map(node => node.name)).toEqual([expect.any(String), 'Projects', 'api']);
  const api = folder.nodes.find(node => node.name === 'api')!;
  // The same question asked again while it waits has one answer.
  const asks = await Promise.all(Array.from({ length: 24 }, () => h['repos.local']({ generation: 4, folder: folder.id, node: api.id })));
  expect(asks.every(item => item.state === 'ready')).toBe(true);
  // Walks asked for at once share the one that runs.
  const scans = await Promise.all(Array.from({ length: 5 }, () => h['repos.scanFolder']({ generation: 4, folder: folder.id })));
  expect(new Set(scans.map(scan => JSON.stringify(scan))).size).toBe(1);
});

it('takes a folder back only when the person picks the same path again, and knows it after a restart', async () => {
  const code = join(base, 'code');
  repository(join(code, 'api'));
  picked = [code];
  let c = service();
  const id = (await c.handlers['repos.addFolder']({ generation: 4 })).added!;
  const row = db.folders.get(id)!;
  // Another folder at the same path: the identity is another one, as after the disk was connected anew.
  renameSync(code, join(base, 'moved'));
  repository(join(code, 'web'));
  symlinkSync(join(base, 'moved'), join(base, 'link'));
  const state = async () => (await c.handlers['repos.scanFolder']({ generation: 4, folder: id })).folders[0]!.state;
  expect(await state()).toBe('missing');
  const sealed: string[][] = [];
  const confirm = (generation = 4) => c.confirm({ generation, folder: id }, repositories => sealed.push(repositories));

  await expect(confirm(1)).rejects.toThrow();
  await expect(c.confirm({ generation: 4, folder: '11111111-1111-4111-8111-111111111111' }, () => {})).rejects.toThrow();
  expect(asked).toHaveLength(1);
  // Cancelled, another path, a link to the old folder, nothing there, signed out while the window was open: no change.
  picked = undefined;
  expect(await confirm()).toMatchObject({ folders: [{ id, state: 'missing' }] });
  for (const [path, refused] of [[join(base, 'moved'), 'different'], [join(base, 'link'), 'different'], [join(base, 'gone'), 'unreadable']] as const) {
    picked = [path];
    const answer = await confirm();
    expect(answer).toMatchObject({ refused, folders: [{ id, state: 'missing' }] });
    expect(answer.confirmed).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain(base);
  }
  picked = [code];
  const known = c;
  c = service(() => { signedIn = false; });
  await expect(confirm()).rejects.toThrow();
  signedIn = true;
  c = known;
  expect(db.folders.get(id)).toEqual(row);
  expect(sealed).toEqual([]);
  expect(await state()).toBe('missing');

  const answer = await confirm();
  expect(answer).toMatchObject({ confirmed: true, folders: [{ id, state: 'ready', repositories: 1 }] });
  expect(answer.folders[0]!.nodes.map(node => node.name)).toEqual(['code', 'web']);
  expect(asked.at(-1)!.defaultPath).toBe(base);
  expect(db.folders.get(id)).toMatchObject({ id, path: code });
  expect(sealed).toEqual([[]]);
  db.close();
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  c = service();
  expect((await c.handlers['repos.folders']({ generation: 4 })).folders).toMatchObject([{ id, state: 'ready', repositories: 1 }]);
  // Put in its place once more, it is closed again; the first folder back at the path needs no new consent to its settings.
  renameSync(code, join(base, 'web-away'));
  repository(join(code, 'third'));
  expect(await state()).toBe('missing');
  rmSync(code, { recursive: true });
  renameSync(join(base, 'web-away'), code);
  const back = await confirm();
  expect(back).toMatchObject({ folders: [{ id, state: 'ready' }] });
  expect(back.confirmed).toBeUndefined();
  expect(sealed).toHaveLength(1);
});

it('does not confirm a folder that would not be added now', async () => {
  const code = join(base, 'code');
  mkdirSync(code);
  picked = [code];
  const c = service();
  const id = (await c.handlers['repos.addFolder']({ generation: 4 })).added!;
  // Flow's folder was moved to where the person's one was.
  const row = db.folders.get(id)!;
  rmSync(code, { recursive: true });
  mkdirSync(join(home, 'workspace'), { recursive: true });
  const inner = localFolderHandlers({ db, home: code, owner: () => 'owner', window: () => ({}) as never, user: base,
    dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [code] }) }) as never });
  mkdirSync(code);
  expect(await inner.confirm({ generation: 4, folder: id }, () => {})).toMatchObject({ refused: 'flow' });
  expect(db.folders.get(id)).toEqual(row);
});

it('answers for the repository the person stopped on when they walk the tree with the arrow keys (S8-12)', async () => {
  const code = join(base, 'code');
  const names = Array.from({ length: 24 }, (_, index) => 'repo-' + String(index).padStart(2, '0'));
  for (const name of names) repository(join(code, name));
  const h = handlers();
  picked = [code];
  const folder = (await h['repos.addFolder']({ generation: 4 })).folders[0]!;
  const nodes = names.map(name => folder.nodes.find(node => node.name === name)!);
  const asks = await Promise.allSettled(nodes.map(node => h['repos.local']({ generation: 4, folder: folder.id, node: node.id })));
  expect(asks.at(-1)).toMatchObject({ status: 'fulfilled', value: { state: 'ready', name: 'repo-23' } });
  expect(asks.filter(item => item.status === 'rejected').length).toBeGreaterThan(0);
});
