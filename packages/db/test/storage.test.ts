import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');
let home: string;
let store: Storage | undefined;

function readDb<T>(file: string, fn: (db: Database.Database) => T) {
  const db = new Database(join(home, file), { fileMustExist: true });
  try { return fn(db); } finally { db.close(); }
}
async function start(folder = migrationsFolder) {
  store?.close();
  store = undefined;
  store = await openStorage(home, { migrationsFolder: folder });
  return store;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-db-'));
  mkdirSync(join(home, 'state'));
  mkdirSync(join(home, 'backups'));
});
afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(home, { recursive: true, force: true });
});

it('isolates databases and keeps settings across restart and runtime reset', async () => {
  const first = await start();
  expect(first.getSettings('data')).toEqual({ logLevel: 'info', logRetentionDays: 30 });
  first.setSettings('data', { logLevel: 'debug' });
  first.setSettings('data', { logRetentionDays: 7 });
  expect((await start()).getSettings('data')).toEqual({ logLevel: 'debug', logRetentionDays: 7 });
  for (const name of ['flow.db', 'state/runtime.db']) {
    readDb(name, db => {
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all();
      expect(names.includes('settings')).toBe(name === 'flow.db');
      expect(names.includes('audit_log')).toBe(name !== 'flow.db');
    });
  }
  store?.close();
  store = undefined;
  unlinkSync(join(home, 'state/runtime.db'));
  expect((await start()).getSettings('data').logRetentionDays).toBe(7);
});

it('takes a usable snapshot of the previous schema before an upgrade', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'flow/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries.pop();
  writeFileSync(path, JSON.stringify(journal));
  (await start(old)).setSettings('codex', { slots: 3 });
  expect(readdirSync(join(home, 'backups'))).toHaveLength(0);
  expect((await start()).getSettings('codex').slots).toBe(3);
  const copies = readdirSync(join(home, 'backups'));
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatch(/^before-migration-/);
  readDb('backups/' + copies[0], db => {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.prepare('SELECT value FROM settings').pluck().get()).toBe('{"slots":3}');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'repos'").get()).toBeUndefined();
  });
  await expect(start(old)).rejects.toThrow('Неизвестная версия');
});

it('backs up current WAL data once per day', async () => {
  const db = await start();
  db.setSettings('general', { theme: 'dark' });
  await db.backup();
  await db.backup();
  const files = readdirSync(join(home, 'backups'));
  expect(files).toHaveLength(1);
  readDb('backups/' + files[0], snapshot => {
    expect(snapshot.prepare("SELECT json_extract(value, '$.theme') FROM settings").pluck().get()).toBe('dark');
  });
});

it('allows inserts but blocks audit updates, deletes and replacements', async () => {
  (await start()).setSettings('general', { theme: 'dark' });
  readDb('state/runtime.db', db => {
    const row = db.prepare('SELECT * FROM audit_log').get();
    expect(row).toMatchObject({ id: 1, actor: 'user', action: 'settings.changed', target: 'general', fields: '["theme"]' });
    for (const sql of [
      "UPDATE audit_log SET actor = 'other'",
      'DELETE FROM audit_log',
      "INSERT OR REPLACE INTO audit_log VALUES (1, 0, 'other', 'x', 'y', '[]')",
    ]) expect(() => db.exec(sql)).toThrow(/append-only/);
    expect(db.prepare('SELECT * FROM audit_log').get()).toEqual(row);
  });
});

it('rejects invalid groups and rolls a change back if the audit insert fails', async () => {
  const db = await start();
  expect(() => db.setSettings('general', { slots: 2 } as never)).toThrow();
  expect(() => db.setSettings('data', { logLevel: 'info', logRetentionDays: undefined })).toThrow();
  readDb('state/runtime.db', db => {
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'unwritable'); END;");
  });
  expect(() => db.setSettings('codex', { slots: 3 })).toThrow();
  expect(db.getSettings('codex').slots).toBe(1);
  expect(readDb('flow.db', db => db.prepare('SELECT count(*) FROM settings').pluck().get())).toBe(0);
});

it('refuses to follow a substituted database path', async () => {
  const target = join(home, 'target');
  writeFileSync(target, 'unchanged');
  symlinkSync(target, join(home, 'flow.db'));
  await expect(start()).rejects.toThrow(/Небезопасный/);
  expect(readFileSync(target, 'utf8')).toBe('unchanged');
});

it('rejects a symlink in place of a daily backup', async () => {
  const db = await start();
  const name = 'flow-' + new Date().toISOString().slice(0, 10) + '.db';
  symlinkSync(join(home, 'flow.db'), join(home, 'backups', name));
  await expect(db.backup()).rejects.toThrow(/Небезопасный/);
});

it('stops the migration when the backup folder is unavailable', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  const path = join(old, 'flow/meta/_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries.pop();
  writeFileSync(path, JSON.stringify(journal));
  await start(old);
  rmSync(join(home, 'backups'), { recursive: true });
  symlinkSync(join(home, 'state'), join(home, 'backups'), 'dir');
  await expect(start()).rejects.toThrow(/Недоступна/);
  expect(readDb('flow.db', db => db.prepare("SELECT name FROM sqlite_master WHERE name = 'repos'").get())).toBeUndefined();
});

it('upgrades the old external-context flag without relaxing IPC or losing the user threshold', async () => {
  const db = await start();
  db.setSettings('memory', { memoryMinRemaining: 50, memoryEnabled: false });
  readDb('flow.db', file => {
    file.prepare("UPDATE settings SET value = json_set(value, '$.memoryDisableOnExternalContext', json('false')) WHERE name = 'memory'").run();
  });
  const updated = await start();
  expect(updated.getSettings('memory')).toEqual({
    memoryEnabled: false, memoryMinRemaining: 50, memoryDisableOnExternalContext: true,
  });
  expect(() => updated.setSettings('memory', { memoryDisableOnExternalContext: false as never })).toThrow();
});

it('separates replay from other modes on claim, restart and cancellation', async () => {
  const { runs } = await start();
  const event = { source: 'manual' as const, key: '1', project: 'test', title: 'Sample', time: new Date().toISOString() };
  const { run } = runs.enqueue('engine-check', event);
  readDb('state/runtime.db', db => db.prepare("UPDATE runs SET mode='live' WHERE id=?").run(run.id));
  expect(runs.claim(1, ['engine-check'])).toBeUndefined();
  expect(() => runs.finish(run.id, 'cancelled')).toThrow('Unknown run');
  expect(runs.list()).toEqual([]);
  readDb('state/runtime.db', db => db.prepare("UPDATE runs SET status='waiting' WHERE id=?").run(run.id));
  expect((await start()).runs.stranded()).toEqual([]);
  readDb('state/runtime.db', db => expect(db.prepare('SELECT status FROM runs').pluck().get()).toBe('waiting'));
});

it('persists a replay cursor across restarts and refuses a stale acknowledgement', async () => {
  const first = (await start()).sentry;
  expect(first.read()).toBeNull();
  expect(() => first.save(null, 'untrustedCursor')).toThrow();
  first.save(null, 'sample:241');
  const second = (await start()).sentry;
  expect(second.read()).toBe('sample:241');
  second.save('sample:241', 'sample:242');
  expect(() => second.save('sample:241', 'sample:240')).toThrow('Cursor changed');
  expect(second.read()).toBe('sample:242');
});
