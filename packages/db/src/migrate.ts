import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';

export interface DatabaseOptions {
  migrationsFolder: string;
  nativeBinding?: string;
}

export function checkDirectory(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error('Недоступна папка базы данных.');
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Небезопасный путь к базе данных.');
  return stat;
}

export function checkDatabasePath(path: string) {
  checkDirectory(dirname(path));
  for (const suffix of ['-wal', '-shm', '-journal']) regularFile(path + suffix);
  return regularFile(path);
}

export function openFile(path: string, nativeBinding?: string): Database.Database {
  checkDatabasePath(path);
  const db = new Database(path, { nativeBinding });
  try {
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') throw new Error('WAL недоступен.');
    db.pragma('foreign_keys = ON');
    db.pragma('recursive_triggers = ON');
    db.pragma('trusted_schema = OFF');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function migrationPlan(db: Database.Database, migrationsFolder: string) {
  const migrations = readMigrationFiles({ migrationsFolder });
  const initialized = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
  const applied = initialized ? db.prepare<[], { hash: string; created_at: number }>(
    'SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at',
  ).all() : [];

  // Refuse downgrades and modified migrations before either database changes.
  if (!migrations.length || applied.some((row, index) =>
    migrations[index]?.folderMillis !== row.created_at || migrations[index]?.hash !== row.hash)) {
    throw new Error('Неизвестная версия базы данных.');
  }
  return {
    pending: applied.length < migrations.length,
    apply: () => migrate(drizzle(db), { migrationsFolder }),
  };
}

// SQLite's online backup also sees committed WAL pages. Never expose a partial copy.
export async function backup(db: Database.Database, folder: string, forMigration: boolean) {
  checkDirectory(dirname(folder));
  checkDirectory(folder);
  const day = new Date().toISOString().slice(0, 10);
  const name = forMigration ? 'before-migration-' + day + '-' + randomUUID() : 'flow-' + day;
  const destination = join(folder, name + '.db');
  if (!forMigration && regularFile(destination)?.size) return;
  const temporary = join(folder, '.' + randomUUID() + '.tmp');
  try {
    await db.backup(temporary);
    checkDirectory(dirname(folder));
    checkDirectory(folder);
    if (!regularFile(temporary)?.size) throw new Error('Не удалось создать копию базы данных.');
    renameSync(temporary, destination);
  } finally {
    checkDirectory(dirname(folder));
    checkDirectory(folder);
    if (regularFile(temporary)) unlinkSync(temporary);
  }
}

export function backupReport(folder: string) {
  checkDirectory(dirname(folder));
  checkDirectory(folder);
  let newest = 0;
  let backups = 0;
  for (const file of readdirSync(folder)) {
    if (!/^(?:flow|before-migration|manual|before-reset|before-import)-[a-f0-9-]+\.db$/.test(file)) continue;
    const info = regularFile(join(folder, file));
    if (info?.size) {
      backups++;
      newest = Math.max(newest, info.mtimeMs);
    }
  }
  return { backups, lastBackup: newest ? new Date(newest).toISOString() : null };
}

// A reset must not accept yesterday's daily backup or a partial file.
export async function verifiedBackup(db: Database.Database, folder: string, purpose: 'manual' | 'before-reset' | 'before-import', nativeBinding?: string) {
  if (purpose !== 'manual' && purpose !== 'before-reset' && purpose !== 'before-import') throw new Error('Unknown backup');
  function check() {
    checkDirectory(dirname(folder));
    checkDirectory(folder);
  }
  check();
  const name = purpose + '-' + randomUUID() + '.db';
  const destination = join(folder, name);
  const temporary = join(folder, '.' + randomUUID() + '.tmp');
  try {
    if (checkDatabasePath(temporary) || checkDatabasePath(destination)) throw new Error('Duplicate backup');
    await db.backup(temporary);
    check();
    const identity = checkDatabasePath(temporary);
    if (!identity?.size) throw new Error('Empty backup');
    const reader = new Database(temporary, { readonly: true, fileMustExist: true, nativeBinding });
    try {
      reader.pragma('trusted_schema = OFF');
      if (reader.pragma('integrity_check', { simple: true }) !== 'ok' ||
          reader.prepare('PRAGMA foreign_key_check').get() ||
          !reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get() ||
          reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get())
        throw new Error('Invalid backup');
    } finally { reader.close(); }
    check();
    const verified = checkDatabasePath(temporary);
    if (verified?.dev !== identity.dev || verified.ino !== identity.ino || verified.size !== identity.size || checkDatabasePath(destination))
      throw new Error('Backup changed during verification');
    renameSync(temporary, destination);
    return 'backups/' + name;
  } finally {
    check();
    for (const suffix of ['', '-wal', '-shm']) if (regularFile(temporary + suffix)) unlinkSync(temporary + suffix);
  }
}
