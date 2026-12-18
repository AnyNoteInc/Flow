import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { openProjectSlot, prepareWorkspace } from '@flow/engine';
import { questionSlot, trainingFiles } from '@flow/config';
import type { RepositoryConfig, RepositorySlot } from '@flow/shared';
import { projectWorkspaces, type ProjectWorkspaces } from './project-workspaces';
import { examples, localLocation } from './repositories';
import { processMemories } from './process-memory';

let db: Storage, home: string, pool: ProjectWorkspaces;
const { id, remote } = examples[0]!;
const config: RepositoryConfig = { id, remote, enabled: true, perimeter: false, links: {}, source: 'local',
  defaultBranch: 'main', setup: 'pnpm install', test: 'pnpm test', agents: ['developer'], workflows: [] };
const allowed = () => true;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const save = (patch: Partial<RepositoryConfig> = {}) =>
  db.repos.save({ ...config, ...patch }, db.repos.get(id)?.revision ?? null, db.access.epoch());
beforeEach(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-projects-'));
  for (const name of ['state', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  await prepareWorkspace(home, 'workspace');
  pool = projectWorkspaces(home, db);
});
afterEach(async () => { await pool.close(); db.close(); rmSync(home, { recursive: true, force: true }); });
it('uses two detached slots at the same commit, and excludes unsaved changes from both', async () => {
  save();
  db.setSettings('codex', { slots: 2 });
  const file = 'src/RefundService.ts';
  const source = join(home, localLocation(config), file);
  await pool.run(id, 1, allowed, async ({ slot, tree }) => {
    expect(questionSlot(home, slot)).toEqual(tree);
    const extra = join(tree, 'AGENTS.md');
    writeFileSync(extra, 'untrusted');
    expect(() => questionSlot(home, slot)).toThrow('Unknown file');
    rmSync(extra);
    expect(() => questionSlot(home, { ...slot, commit: '1'.repeat(40) })).toThrow();
    expect(readFileSync(join(tree, '.git'), 'utf8')).toContain('worktrees');
  });
  writeFileSync(source, 'local edits');
  const gate = barrier();
  const paths = new Set<string>();
  const tasks = [0, 1].map(() => pool.run(id, 1, allowed, async ({ slot, tree }) => {
    expect(readFileSync(join(tree, file), 'utf8')).toEqual(trainingFiles(id)[file]);
    paths.add(tree);
    if (paths.size === 2) gate.resolve();
    await gate.promise;
    return slot.commit;
  }));
  const commits = await Promise.all(tasks);
  expect(commits[0]).toEqual(commits[1]);
  expect(paths.size).toBe(2);
  expect(readFileSync(source, 'utf8')).toBe('local edits');
  expect(readdirSync(join(home, 'workspace/worktrees'))).toEqual([]);
  expect(db.repos.stranded()).toEqual([]);
}, 25_000);
it('checks the perimeter again before dispatch, on exit and before showing team memory', async () => {
  const blocked = vi.fn(async () => {});
  const secrets = createRedactor();
  const memories = processMemories(home, db, { owner: () => 'a'.repeat(64), sessionId: () => 'test' },
    secrets, { query: vi.fn() }, () => {}).session();
  save({ perimeter: true });
  await expect(pool.run(id, 1, allowed, blocked)).rejects.toThrow();
  expect(readdirSync(join(home, 'workspace/repos'))).toEqual([]);
  save();
  const started = barrier(), hold = barrier();
  const running = pool.run(id, 2, allowed, async () => { started.resolve(); await hold.promise; });
  await started.promise;
  const next = pool.run(id, 2, allowed, blocked);
  expect(memories.library.list().items.some(note => note.entry.scope.kind === 'team')).toBe(true);
  const team = join(home, localLocation(config), '.flow/memory.md');
  const original = readFileSync(team, 'utf8');
  writeFileSync(team, original.replace('Перед возвратом', 'Подмена'));
  expect(memories.library.list().items).toEqual([]);
  expect(readFileSync(team, 'utf8')).toContain('Подмена');
  writeFileSync(team, original);
  save({ perimeter: true });
  expect(memories.library.list().items).toEqual([]);
  hold.resolve();
  const result = await Promise.allSettled([running, next]);
  expect(result.map(item => item.status)).toEqual(['rejected', 'rejected']);
  expect(blocked).not.toHaveBeenCalled();
}, 15_000);
it('validates clone metadata, refuses links, replaced roots and modified read-only results', async () => {
  const item = save({ source: 'clone', defaultBranch: 'develop' });
  const source = join(home, localLocation(item));
  await expect(pool.run(id, 1, allowed, async slot => {
    writeFileSync(join(slot.tree, 'src/orders.ts'), 'untrusted');
    return true;
  })).rejects.toThrow('Read-only');
  renameSync(join(source, 'src'), join(source, 'user'));
  symlinkSync(join(source, 'user'), join(source, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  const invoke = vi.fn(async () => {});
  await expect(pool.run(id, 1, allowed, invoke)).rejects.toThrow();
  rmSync(join(source, 'src'));
  renameSync(join(source, 'user'), join(source, 'src'));
  const settings = join(source, '.git/config');
  const original = readFileSync(settings);
  writeFileSync(settings, 'bad');
  await expect(pool.run(id, 1, allowed, invoke)).rejects.toThrow();
  writeFileSync(settings, original);
  renameSync(source, source + '-before');
  mkdirSync(source);
  await expect(pool.run(id, 1, allowed, invoke)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
}, 20_000);
it('removes an abandoned slot only if its identity is still the one in the runtime database', async () => {
  const item = save();
  const input = { item, home, workspace: 'workspace' as const, files: trainingFiles(id), store: db.repos, check: allowed,
    inspect: (slot: RepositorySlot) => questionSlot(home, slot) };
  const clean = await openProjectSlot(input);
  const changed = await openProjectSlot(input);
  const original = join(changed.tree, '..');
  renameSync(original, original + '-old');
  mkdirSync(original);
  pool.recover();
  expect(existsSync(clean.tree)).toBe(false);
  expect(existsSync(original)).toBe(true);
  expect(db.repos.stranded().map(row => row.run)).toEqual([changed.slot.run]);
  expect(existsSync(join(home, localLocation(config)))).toBe(true);
}, 20_000);


it('keeps a foreign directory inserted under an otherwise valid slot on close and recovery', async () => {
  save();
  let file = '';
  await expect(pool.run(id, 1, allowed, async slot => {
    renameSync(slot.tree, join(home, 'before'));
    mkdirSync(slot.tree);
    file = join(slot.tree, 'mine.txt');
    writeFileSync(file, 'unsaved');
  })).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('unsaved');
  pool.recover();
  expect(readFileSync(file, 'utf8')).toBe('unsaved');
});


it('recovers the exact renamed repository after a database interruption without resetting local edits', async () => {
  const item = save();
  const bind = vi.spyOn(db.repos, 'bind').mockImplementationOnce(() => { throw new Error('test failure'); });
  await expect(pool.run(id, 1, allowed, async () => {})).rejects.toThrow('test failure');
  bind.mockRestore();
  const path = join(home, localLocation(item), 'src/orders.ts');
  writeFileSync(path, 'local draft');
  const text = await pool.run(id, 1, allowed, async ({ tree }) => readFileSync(join(tree, 'src/orders.ts'), 'utf8'));
  expect(text).toBe(trainingFiles(id)['src/orders.ts']);
  expect(readFileSync(path, 'utf8')).toBe('local draft');
  expect(db.repos.binding(id, 'workspace', 'local')?.pending).toBeNull();
});


it('cleans the verified intermediate clone if access expires before checkout', async () => {
  save();
  const root = join(home, 'workspace/worktrees');
  const work = vi.fn(async () => {});
  await expect(pool.run(id, 1, () => !readdirSync(root).some(key => existsSync(join(root, key, 'admin'))), work)).rejects.toThrow();
  pool.recover();
  expect(work).not.toHaveBeenCalled();
  expect(db.repos.stranded()).toEqual([]);
  expect(readdirSync(root)).toEqual([]);
});
