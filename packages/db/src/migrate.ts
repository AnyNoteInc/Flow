import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';

export interface DatabaseOptions {
  migrationsFolder: string;
  nativeBinding?: string;
  now?: () => number;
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
// Migration copies are kept per database: the newest few, never the one just made.
const MIGRATION_COPIES = 3;

export async function backup(db: Database.Database, folder: string, forMigration: boolean,
  prefix: 'before-migration' | 'runtime-before-migration' = 'before-migration') {
  checkDirectory(dirname(folder));
  checkDirectory(folder);
  const day = new Date().toISOString().slice(0, 10);
  const name = forMigration ? prefix + '-' + day + '-' + randomUUID() : 'flow-' + day;
  const destination = join(folder, name + '.db');
  if (!forMigration && regularFile(destination)?.size) return;
  const temporary = join(folder, '.' + randomUUID() + '.tmp');
  try {
    await db.backup(temporary);
    checkDirectory(dirname(folder));
    checkDirectory(folder);
    if (!regularFile(temporary)?.size) throw new Error('Не удалось создать копию базы данных.');
    renameSync(temporary, destination);
    // Pruning is housekeeping: an odd file in the folder must not block the migration.
    if (forMigration) try { pruneMigrationCopies(folder, prefix, destination); } catch { /* keep all */ }
  } finally {
    checkDirectory(dirname(folder));
    checkDirectory(folder);
    if (regularFile(temporary)) unlinkSync(temporary);
  }
}

function pruneMigrationCopies(folder: string, prefix: string, keep: string) {
  const pattern = new RegExp('^' + prefix + '-\\d{4}-\\d{2}-\\d{2}-[a-f0-9-]{36}\\.db$');
  const copies = readdirSync(folder).filter(file => pattern.test(file)).map(file => join(folder, file))
    .flatMap(path => { const info = regularFile(path); return info ? [{ path, time: info.mtimeMs }] : []; })
    .sort((a, b) => b.time - a.time);
  for (const { path } of copies.slice(MIGRATION_COPIES)) if (path !== keep) unlinkSync(path);
}

export function backupReport(folder: string) {
  checkDirectory(dirname(folder));
  checkDirectory(folder);
  let newest = 0;
  let backups = 0;
  for (const file of readdirSync(folder)) {
    if (!/^(?:flow|before-migration|runtime-before-migration|manual|before-reset|before-import|before-restore)-[a-f0-9-]+\.db$/.test(file)) continue;
    const info = regularFile(join(folder, file));
    if (info?.size) {
      backups++;
      newest = Math.max(newest, info.mtimeMs);
    }
  }
  return { backups, lastBackup: newest ? new Date(newest).toISOString() : null };
}

// A reset must not accept yesterday's daily backup or a partial file.
export type BackupPurpose = 'manual' | 'before-reset' | 'before-import' | 'before-restore';
export async function verifiedBackup(db: Database.Database, folder: string, purpose: BackupPurpose | 'daily',
  nativeBinding?: string, time = Date.now()) {
  if (!['manual', 'before-reset', 'before-import', 'before-restore', 'daily'].includes(purpose)) throw new Error('Unknown backup');
  function check() {
    checkDirectory(dirname(folder));
    checkDirectory(folder);
  }
  check();
  const base = 'flow-' + new Date(time).toISOString().slice(0, 10);
  const name = purpose === 'daily' ? base + (regularFile(join(folder, base + '.db')) ? '-' + randomUUID() : '') + '.db' :
    purpose + '-' + randomUUID() + '.db';
  const destination = join(folder, name);
  const temporary = join(folder, '.' + randomUUID() + '.tmp');
  try {
    if (checkDatabasePath(temporary) || checkDatabasePath(destination)) throw new Error('Duplicate backup');
    await db.backup(temporary);
    check();
    const identity = checkDatabasePath(temporary);
    if (!identity?.size) throw new Error('Empty backup');
    const reader = new Database(temporary, { fileMustExist: true, nativeBinding });
    try {
      reader.pragma('trusted_schema = OFF');
      if (reader.pragma('journal_mode=DELETE', { simple: true }) !== 'delete' ||
          reader.pragma('integrity_check', { simple: true }) !== 'ok' ||
          reader.prepare('PRAGMA foreign_key_check').get() ||
          !reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get() ||
          reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get())
        throw new Error('Invalid backup');
    } finally { reader.close(); }
    check();
    const verified = checkDatabasePath(temporary);
    if (verified?.dev !== identity.dev || verified.ino !== identity.ino || verified.size !== identity.size || checkDatabasePath(destination))
      throw new Error('Backup changed during verification');
    const content = readFileSync(temporary);
    const digest = createHash('sha256').update(content).digest('hex');
    check();
    const latest = checkDatabasePath(temporary);
    if (latest?.dev !== verified.dev || latest.ino !== verified.ino || latest.mtimeMs !== verified.mtimeMs ||
        latest.size !== content.length || checkDatabasePath(destination)) throw new Error('Copy modified before publication');
    renameSync(temporary, destination);
    return { path: 'backups/' + name, digest, bytes: content.length };
  } finally {
    check();
    for (const suffix of ['', '-wal', '-shm']) if (regularFile(temporary + suffix)) unlinkSync(temporary + suffix);
  }
}
