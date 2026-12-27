import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { defaultProcessMemory, runsForever, standardLimits } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

let db: Storage, home: string, dir: string, now: number;
const owner = 'f'.repeat(64);
const day = 86_400_000;
// What a restore does with each table of flow.db: brings it back, keeps it as it is now, or joins both.
const restored = ['ui'];
const kept = ['access_revision', 'backup_receipts', 'browser_accounts', 'chat_routes', 'comm_rules', 'company_connections', 'computer_apps',
  'config_index', 'connectors', 'local_branches', 'local_folders', 'local_repositories', 'memory_library', 'memory_settings', 'permissions',
  'rules', 'schedules', 'team_packages', 'trust', 'watch_message_refs', 'watched_threads', 'watches'];
const mixed = ['project_roots', 'repos', 'settings'];
let eligible: boolean;
const open = (enabled = true, mode: 'replay' | 'live' = 'replay') => openStorage(home, { mode, migrationsFolder: join(import.meta.dirname, '../migrations'),
  authorizeRestore: enabled ? (root, current) => eligible && root === home && current === mode : undefined, now: () => now });
const read = (path: string) => readFileSync(join(home, path));
const entry = (path: string) => {
  const result = db.restoreChoices(true).entries.find(item => item.path === path)!;
  return { path, digest: result.digest };
};

beforeEach(async () => {
  eligible = true;
  now = Date.parse('2026-12-01T09:00Z');
  home = mkdtempSync(join(tmpdir(), 'flow-daily-'));
  dir = join(home, 'backups');
  mkdirSync(join(home, 'state'));
  mkdirSync(dir);
  db = await open();
  db.memory(owner).claim();
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

it('rotates only seven verified UTC days, preserves manual copies and does not delete unrelated files', async () => {
  const manual = await db.snapshot('manual');
  const personal = join(dir, 'flow-2001-01-01.db');
  writeFileSync(personal, 'belongs to someone else');
  for (let i = 0; i < 10; i++) {
    db.setSettings('codex', { slots: i + 1 });
    await Promise.all([db.backup(), db.backup()]);
    now += day;
  }
  const choices = db.restoreChoices(true);
  expect(choices.entries.map(row => row.path)).toContain(manual);
  expect(choices.entries.filter(row => row.path.startsWith('backups/flow-'))).toHaveLength(7);
  expect(choices.entries[0]?.path).toBe('backups/flow-2026-12-10.db');
  expect(existsSync(join(dir, 'flow-2026-12-03.db'))).toBe(false);
  expect(readFileSync(personal, 'utf8')).toBe('belongs to someone else');
});

it('does not count broken receipts against retention and regenerates a corrupted daily snapshot without overwriting it', async () => {
  for (let i = 0; i < 7; i++) { await db.backup(); now += day; }
  const choices = db.restoreChoices(true).entries;
  const first = choices.at(-1)!;
  for (const copy of choices.slice(0, -1)) writeFileSync(join(home, copy.path), 'broken');
  await db.backup();
  const eighth = db.restoreChoices(true).entries[0]!;
  writeFileSync(join(home, eighth.path), 'other');
  await db.backup();
  expect(read(eighth.path).toString()).toBe('other');
  const latest = db.restoreChoices(true).entries;
  expect(latest).toHaveLength(2);
  expect(latest.at(-1)).toEqual(first);
  expect(latest[0]?.path).toMatch(/2026-12-08-/);
});

it('restores final WAL settings after close, retaining last-minute revocations and compatible project roots', async () => {
  db.setSettings('general', { theme: 'dark' });
  db.setSettings('codex', { slots: 4 });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: ['workflow'] });
  const chosen = entry(await db.snapshot('manual'));
  expect(existsSync(join(home, 'flow.db-wal'))).toBe(true);
  db.setSettings('general', { theme: 'light' });
  db.setSettings('codex', { slots: 2 });
  const project = { id: 'catalog-api', source: 'clone' as const };
  db.repos.save({ ...project, remote: 'https://gitlab.invalid/store/catalog-api.git', defaultBranch: 'main',
    setup: '', test: '', perimeter: true, enabled: true, links: {}, agents: [], workflows: [] }, null, db.access.epoch());
  const root = { ...project, workspace: 'workspace' as const, identity: owner, metadata: '1'.repeat(64), commit: '1'.repeat(40) };
  db.repos.beginBinding(root, randomUUID());
  db.repos.bind(root);
  const before = await db.snapshot('before-restore');
  const recover = db.prepareRestore(chosen, before);
  expect(recover).toThrow(/Close current/);
  db.permissions.set('chat', 'watch_create', 'deny');
  db.setSettings('memory', { memoryEnabled: false });
  db.setSettings('watches', { watchLimits: { ...standardLimits, semantic: false } });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: [], cleanup: false });
  const epoch = db.access.epoch();
  db.close();
  recover();
  expect(() => recover()).toThrow();
  expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([]);
  db = await open();
  expect(db.getSettings('general').theme).toBe('dark');
  expect(db.getSettings('codex').slots).toBe(4);
  expect(db.permissions.policy('chat', 'watch_create')).toBe('deny');
  expect(db.access.epoch()).toBeGreaterThan(epoch);
  expect(db.getSettings('memory').memoryEnabled).toBe(false);
  expect(db.getSettings('watches').watchLimits?.semantic).toBe(false);
  expect(db.memory(owner).settings()).toMatchObject({ automatic: [], cleanup: false });
  expect(db.repos.binding(project.id, 'workspace', 'clone')).toMatchObject(root);
  expect(entry(before).digest).toHaveLength(64);
  expect(entry(chosen.path)).toEqual(chosen);
});

it('brings back what a copy is for and no decision about access made since', async () => {
  const site = 'ci.flow.test', app = 'com.example.Notes', other = 'com.example.Calendar';
  db.browser.setAccount(site, { username: 'robot', secret: 'browser-account-1' });
  db.computer.met(app, 'Notes'); db.computer.setPolicy(app, 'look');
  const chosen = entry(await db.snapshot('manual'));
  db.browser.setAccount(site, null);
  db.computer.setPolicy(app, 'deny'); db.computer.met(other, 'Calendar'); db.computer.setPolicy(other, 'deny');
  const recover = db.prepareRestore(chosen, await db.snapshot('before-restore'));
  db.close(); recover();
  // Every table is either brought back by a copy or kept as it is now. A new one has to choose.
  const raw = new Database(join(home, 'flow.db'), { readonly: true });
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%migrations%' ORDER BY name").pluck().all();
  raw.close();
  expect(tables).toEqual([...restored, ...kept, ...mixed].sort());
  db = await open();
  expect(db.browser.accounts()).toEqual([]);
  expect(db.computer.rules().map(rule => [rule.app, rule.policy])).toEqual([[other, 'deny'], [app, 'deny']]);
});

it('removes nothing of the history until the person of a released build chooses a term', async () => {
  expect(db.getSettings('data').runRetentionDays).not.toBe(runsForever);
  const live = mkdtempSync(join(tmpdir(), 'flow-term-'));
  for (const part of ['state', 'backups']) mkdirSync(join(live, part));
  const store = await openStorage(live, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
  try {
    expect(store.getSettings('data').runRetentionDays).toBe(runsForever);
    store.setSettings('data', { runRetentionDays: 90 });
    expect(store.getSettings('data').runRetentionDays).toBe(90);
  } finally { store.close(); rmSync(live, { recursive: true, force: true }); }
});

it.each(['digest', 'unregistered', 'hardlink', 'symlink', 'wal', 'late', 'final', 'prior', 'active', 'audit', 'revoked'])(
  'keeps the working database on an unsafe restore · %s', async cause => {
    db.setSettings('general', { theme: 'dark' });
    const selected = entry(await db.snapshot('manual'));
    db.setSettings('general', { theme: 'light' });
    const safety = await db.snapshot('before-restore');
    const target = join(home, selected.path);
    if (cause === 'digest') selected.digest = '1'.repeat(64);
    if (cause === 'unregistered') {
      selected.path = 'backups/manual-' + randomUUID() + '.db';
      writeFileSync(join(home, selected.path), readFileSync(target));
    }
    if (cause === 'hardlink') linkSync(target, join(dir, 'other'));
    if (cause === 'symlink') { rmSync(target); symlinkSync(join(home, safety), target); }
    if (cause === 'wal') writeFileSync(target + '-wal', 'unexpected');
    if (cause === 'audit') {
      const side = new Database(join(home, 'state/runtime.db'));
      try { side.exec("CREATE TRIGGER refuse BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'unavailable'); END;"); }
      finally { side.close(); }
    }
    if (['late', 'final', 'prior', 'active', 'revoked'].includes(cause)) {
      const recover = db.prepareRestore(selected, safety);
      db.close();
      const previous = read('flow.db');
      if (cause === 'late') writeFileSync(target, 'replaced');
      if (cause === 'active') writeFileSync(join(home, 'flow.db-wal'), 'hold');
      if (cause === 'final' || cause === 'prior' || cause === 'revoked') {
        const finish = Database.prototype.close;
        vi.spyOn(Database.prototype, 'close').mockImplementation(function (this: Database.Database) {
          const path = this.name;
          const result = finish.call(this);
          if (path.includes('flow.db.restore-')) {
            if (cause === 'revoked') { eligible = false; return result; }
            const mutate = cause === 'final' ? path : join(home, readdirSync(home)
              .find(name => name.startsWith('flow.db.restore-') && name.endsWith('.tmp') && join(home, name) !== path)!);
            writeFileSync(mutate, Buffer.alloc(readFileSync(mutate).length));
          }
          return result;
        });
      }
      expect(recover).toThrow();
      expect(read('flow.db')).toEqual(previous);
      if (cause === 'revoked') {
        expect(eligible).toBe(false);
        expect(readdirSync(home).filter(name => name.startsWith('flow.db.restore-'))).toEqual([]);
      }
      if (cause === 'active') rmSync(join(home, 'flow.db-wal'));
      vi.restoreAllMocks();
      db = await open();
    } else expect(() => db.prepareRestore(selected, safety)).toThrow();
    expect(db.getSettings('general').theme).toBe('light');
  });

it('requires an explicit restore policy even for a valid same-mode copy', async () => {
  const selected = entry(await db.snapshot('manual'));
  const safety = await db.snapshot('before-restore');
  db.close();
  db = await open(false);
  expect(db.verifyCopy(selected.path)).toBe(selected.digest);
  expect(db.restoreChoices(true)).toMatchObject({ available: false, entries: [] });
  expect(() => db.prepareRestore(selected, safety)).toThrow('unavailable');
});

it('honours revocation while the application is closing without replacing the current database', async () => {
  const selected = entry(await db.snapshot('manual'));
  db.setSettings('general', { theme: 'dark' });
  const apply = db.prepareRestore(selected, await db.snapshot('before-restore'));
  db.close();
  const original = read('flow.db');
  eligible = false;
  expect(apply).toThrow('unavailable');
  expect(read('flow.db')).toEqual(original);
  db = await open();
  expect(db.restoreChoices(true)).toMatchObject({ available: false, entries: [] });
  expect(db.getSettings('general').theme).toBe('dark');
});

it('keeps a messaging revocation made after a backup, including its higher decision revision', async () => {
  const profile = { channel:'telegram',connection:'training' } as const;
  const store = db.comms(owner);
  store.configure({ ...store.access(profile),enabled:true,allowReply:true });
  const enabled = store.access(profile);
  const chosen = entry(await db.snapshot('manual'));
  const safety = await db.snapshot('before-restore');
  const restore = db.prepareRestore(chosen,safety);
  store.configure({ ...enabled,enabled:false,allowReply:false });
  const revoked = store.access(profile);
  db.close();
  restore();
  db = await open();
  expect(db.comms(owner).access(profile)).toEqual(revoked);
  expect(() => db.comms(owner).configure(enabled)).toThrow('Stale permissions');
});

// S6-15: the keychain keeps the current token, so an old address must not come back with a backup.
it('keeps the current company addresses when an older copy is restored', async () => {
  const gitlab = { kind: 'gitlab', name: 'gitlab', origin: 'https://old.company.test/', projects: ['shop/checkout'], token: '${secret:company.gitlab.token}' } as const;
  db.companyConnections.save({ ...gitlab, projects: [...gitlab.projects] }, null);
  const chosen = entry(await db.snapshot('manual'));
  db.companyConnections.save({ ...gitlab, projects: [...gitlab.projects], origin: 'https://new.company.test/' }, 1);
  const current = db.companyConnections.list();
  const restore = db.prepareRestore(chosen, await db.snapshot('before-restore'));
  db.close();
  restore();
  db = await open();
  expect(db.companyConnections.list()).toEqual(current);
});

it.each([
  ['the current one is longer', { runRetentionDays: 30, logRetentionDays: 7 }, { runRetentionDays: 365, logRetentionDays: 90 }, { runRetentionDays: 365, logRetentionDays: 90 }],
  ['the copied one is longer', { runRetentionDays: 365, logRetentionDays: 90 }, { runRetentionDays: 30, logRetentionDays: 7 }, { runRetentionDays: 365, logRetentionDays: 90 }],
  ['now it is without a term', { runRetentionDays: 30 }, { runRetentionDays: runsForever }, { runRetentionDays: runsForever }],
  ['the copy is without a term', {}, { runRetentionDays: 30 }, { runRetentionDays: runsForever }],
])('never deletes more after a restore than before it · %s', async (_, copied, now, after) => {
  db.close();
  db = await open(true, 'live');
  if (Object.keys(copied).length) db.setSettings('data', copied);
  db.setSettings('general', { theme: 'dark' });
  const selected = entry(await db.snapshot('manual'));
  db.setSettings('data', now);
  db.setSettings('general', { theme: 'light' });
  const recover = db.prepareRestore(selected, await db.snapshot('before-restore'));
  db.close(); recover();
  db = await open(true, 'live');
  expect(db.getSettings('data')).toMatchObject(after);
  expect(db.getSettings('general').theme).toBe('dark');
});
