import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { backupEntry, backupRef, restorePath, runsForever, settingsDefaults, type BackupRef, type ExecutionMode } from '@flow/shared';
import { backup, checkDatabasePath, checkDirectory, migrationPlan, verifiedBackup, type BackupPurpose, type DatabaseOptions } from './migrate.js';

const dailyLimit = 7;
type Receipt = { path: string; digest: string; bytes: number; created_at: number; mode: string };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function identity(path: string) {
  const info = lstatSync(path);
  return JSON.stringify([realpathSync(path), info.dev, info.ino, info.birthtimeMs]);
}
function standalone(path: string) {
  const info = checkDatabasePath(path);
  if (!info?.size || ['-wal', '-shm', '-journal'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false })))
    throw new Error('Expected a closed standalone SQLite file');
  return info;
}
function bytes(path: string, expected?: number) {
  const info = standalone(path);
  if (expected !== undefined && info.size !== expected) throw new Error('Unexpected copy size');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
      throw new Error('Changed backup file');
    const content = readFileSync(fd);
    const after = standalone(path);
    if (content.length !== info.size || after.dev !== info.dev || after.ino !== info.ino || after.mtimeMs !== info.mtimeMs)
      throw new Error('Changed backup contents');
    return content;
  } finally { closeSync(fd); }
}

export type AuthorizeRestore = (home: string, mode: ExecutionMode) => boolean;

export function recoveryStore(home: string, db: Database.Database, options: DatabaseOptions & {
  mode: ExecutionMode; authorizeRestore?: AuthorizeRestore;
}) {
  const { mode, nativeBinding, migrationsFolder, now = () => Date.now(), authorizeRestore } = options;
  // The host controls eligibility. A receipt proves integrity, never permission.
  const allowed = () => authorizeRestore?.(home, mode) === true;
  const folder = join(home, 'backups');
  const active = join(home, 'flow.db');
  const homeId = identity(home), folderId = identity(folder), original = identity(active);
  const registered = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_receipts'").get();
  function check() {
    checkDirectory(home);
    checkDirectory(folder);
    if (identity(home) !== homeId || identity(folder) !== folderId || identity(active) !== original) throw new Error('Replaced profile');
  }
  function checked(row: Receipt) {
    check();
    const content = bytes(join(home, restorePath.parse(row.path)), row.bytes);
    if (content.length !== row.bytes || hash(content) !== row.digest) throw new Error('Unverified copy');
    return content;
  }
  function receipt(path: string) {
    const record = db.prepare<[string, string], Receipt>('SELECT * FROM backup_receipts WHERE mode=? AND path=?')
      .get(mode, restorePath.parse(path));
    if (!record) throw new Error('Unknown backup');
    return record;
  }
  function verifyCopy(path: string) {
    const row = receipt(path);
    checked(row);
    return row.digest;
  }
  function list(requested: boolean) {
    const available = requested && registered && allowed();
    const entries: ReturnType<typeof backupEntry.parse>[] = [];
    if (available) for (const row of db.prepare<[string], Receipt>(
      'SELECT * FROM backup_receipts WHERE mode=? ORDER BY created_at DESC,rowid DESC').iterate(mode)) {
      if (!valid(row)) continue;
      entries.push(backupEntry.parse({ path: row.path, digest: row.digest, bytes: row.bytes, createdAt: new Date(row.created_at).toISOString() }));
      if (entries.length === 100) break;
    }
    return { available, daily: dailyLimit, entries };
  }
  async function snapshot(purpose: BackupPurpose | 'daily') {
    check();
    const time = now();
    const copy = await verifiedBackup(db, folder, purpose, nativeBinding, time);
    checked({ ...copy, mode, created_at: time });
    db.prepare('INSERT INTO backup_receipts VALUES(?,?,?,?,?)').run(copy.path, copy.digest, copy.bytes, time, mode);
    return copy.path;
  }
  function valid(row: Receipt) {
    try { checked(row); return true; } catch { return false; }
  }
  function rotate() {
    const items = db.prepare<[string], Receipt>(
      "SELECT * FROM backup_receipts WHERE mode=? AND path LIKE 'backups/flow-%' ORDER BY created_at DESC,rowid DESC").all(mode);
    const retained = new Set<string>();
    for (const row of items) {
      // Neither a matching filename nor a receipt for a corrupt file
      // authorizes deleting it or a different, still usable copy.
      if (!restorePath.safeParse(row.path).success || !valid(row)) continue;
      const day = row.path.slice(13, 23);
      if (retained.size < dailyLimit && !retained.has(day)) { retained.add(day); continue; }
      checked(row);
      unlinkSync(join(home, row.path));
      db.prepare('DELETE FROM backup_receipts WHERE path=? AND digest=?').run(row.path, row.digest);
    }
  }
  let pending: Promise<void> | undefined;
  async function dailyCopy() {
    if (!registered) return backup(db, folder, false);
    check();
    const prefix = 'backups/flow-' + new Date(now()).toISOString().slice(0, 10);
    const rows = db.prepare<[string, string], Receipt>(
      'SELECT * FROM backup_receipts WHERE mode=? AND path LIKE ?').all(mode, prefix + '%');
    if (rows.some(valid)) return;
    if (!checkDatabasePath(join(home, prefix + '.db')))
      db.prepare('DELETE FROM backup_receipts WHERE path=? AND mode=?').run(prefix + '.db', mode);
    await snapshot('daily');
    rotate();
  }

  function daily() {
    pending ??= dailyCopy().finally(() => { pending = undefined; });
    return pending;
  }

  function workingCopy(content: Buffer) {
    const path = join(home, 'flow.db.restore-' + randomUUID() + '.tmp');
    check();
    const fd = openSync(path, 'wx', 0o600);
    const stat = fstatSync(fd);
    function same() {
      check();
      const file = checkDatabasePath(path);
      if (!file || file.dev !== stat.dev || file.ino !== stat.ino || file.birthtimeMs !== stat.birthtimeMs)
        throw new Error('Recovery file replaced');
    }
    function remove() {
      try { same(); unlinkSync(path); } catch { /* Never delete a substituted path. */ }
    }
    try {
      try { same(); writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
      same();
      if (!bytes(path, content.length).equals(content)) throw new Error('Inconsistent temporary copy');
      return { path, same, remove };
    } catch (error) { remove(); throw error; }
  }

  // Only the process holding the profile lock may schedule recovery. The
  // returned action can commit exactly once, after both WAL handles close.
  function prepare(raw: BackupRef, safety: string) {
    if (!allowed()) throw new Error('Restoration unavailable');
    const ref = backupRef.parse(raw);
    const selected = receipt(ref.path);
    const fallback = receipt(safety);
    if (!safety.startsWith('backups/before-restore-') ||
        selected.digest !== ref.digest || selected.path === safety) throw new Error('Wrong recovery receipt');
    checked(selected);
    checked(fallback);
    db.prepare(`INSERT INTO runtime.audit_log(ts,actor,action,target,fields)
      VALUES(?,'user','storage.restore.prepared','settings',?)`)
      .run(now(), JSON.stringify([selected.digest, fallback.digest, fallback.path]));
    let finished = false;
    return () => {
      if (db.open || finished) throw new Error('Close current database first');
      finished = true;
      if (!allowed()) throw new Error('Restoration unavailable');
      check();
      const current = bytes(active);
      const source = checked(selected);
      checked(fallback);
      // Preserve the latest restrictions, including decisions made during
      // online backup or shutdown. Never attach the live database itself.
      const prior = workingCopy(current);
      try {
        const target = workingCopy(source);
        try {
          const stage = new Database(target.path, { fileMustExist: true, nativeBinding });
          let seal: string;
          try {
            stage.pragma('trusted_schema = OFF');
            stage.pragma('foreign_keys = ON');
            if (stage.pragma('integrity_check', { simple: true }) !== 'ok' || stage.prepare('PRAGMA foreign_key_check').get() ||
                migrationPlan(stage, join(migrationsFolder, 'flow')).pending) throw new Error('Incompatible snapshot');
            prior.same();
            if (!bytes(prior.path, current.length).equals(current)) throw new Error('Changed authority');
            stage.prepare('ATTACH DATABASE ? AS prior').run(prior.path);
            if (stage.pragma('prior.integrity_check', { simple: true }) !== 'ok') throw new Error('Invalid current settings');
            preserveLocalAuthority(stage);
            keepLongerHistory(stage, mode);
            stage.exec('DETACH DATABASE prior');
            if (stage.pragma('integrity_check', { simple: true }) !== 'ok' || stage.prepare('PRAGMA foreign_key_check').get())
              throw new Error('Inconsistent restore');
            target.same();
            seal = hash(bytes(target.path));
          } finally { stage.close(); }
          prior.same();
          if (!bytes(prior.path, current.length).equals(current)) throw new Error('Authority changed during restore');
          unlinkSync(prior.path);
          checked(selected);
          checked(fallback);
          if (!bytes(active, current.length).equals(current)) throw new Error('Current database changed');
          target.same();
          if (!allowed() || hash(bytes(target.path)) !== seal) throw new Error('Changed restored contents');
          renameSync(target.path, active);
        } catch (error) { target.remove(); throw error; }
      } finally { prior.remove(); }
    };
  }

  return { daily, snapshot, prepare, list, verifyCopy };
}

// Coming back to an older copy may not start deleting sooner than now, nor sooner than the copy itself did (S8-06).
function keepLongerHistory(stage: Database.Database, mode: ExecutionMode) {
  const { logRetentionDays, runRetentionDays } = settingsDefaults.data;
  // Without a term the history of a released build is kept for good.
  const usual = { logRetentionDays, runRetentionDays: mode === 'replay' ? runRetentionDays : runsForever };
  const read = (side: 'main' | 'prior') => ({ ...usual, ...JSON.parse(stage.prepare<[], string>(`SELECT value FROM ${side}.settings WHERE name='data'`).pluck().get() ?? '{}') as Partial<typeof usual> });
  const copied = read('main'), now = read('prior');
  const terms = Object.fromEntries((['logRetentionDays', 'runRetentionDays'] as const).map(key => [key, Math.max(copied[key], now[key])]));
  stage.prepare(`INSERT INTO main.settings(name,value,updated_at) VALUES('data',?,?) ON CONFLICT(name) DO UPDATE SET value=json_patch(value,excluded.value)`)
    .run(JSON.stringify(terms), Date.now());
}

// Database recovery is not a grant of authority. Never replay an old
// approval, reactivate an automatic trigger or widen the data perimeter.
function preserveLocalAuthority(stage: Database.Database) {
  stage.transaction(() => {
    stage.exec('DELETE FROM main.project_roots');
    for (const table of ['permissions', 'trust', 'config_index', 'team_packages', 'memory_library', 'memory_settings',
      'connectors', 'comm_rules', 'watched_threads', 'rules', 'schedules', 'watches', 'watch_message_refs', 'chat_routes', 'backup_receipts',
      // The addresses that this Mac's secrets belong to (S6-15), the accounts the agent signs in with (S7-08) and what it
      // may do in the programs of this Mac (S8-08).
      'company_connections', 'browser_accounts', 'computer_apps']) {
      stage.exec('DELETE FROM main.' + table + '; INSERT INTO main.' + table + ' SELECT * FROM prior.' + table);
    }
    // Folders of this Mac (S7-10) and Flow's branches of their repositories (S7-11): a copy does not bring back one the
    // person removed, nor lose one made since. Children go first, parents come back first.
    const local = ['local_folders', 'local_repositories', 'local_branches'];
    for (const table of [...local].reverse()) stage.exec('DELETE FROM main.' + table);
    for (const table of local) stage.exec('INSERT INTO main.' + table + ' SELECT * FROM prior.' + table);
    stage.exec(`DELETE FROM main.settings WHERE name IN ('memory','watches');
      INSERT INTO main.settings SELECT * FROM prior.settings WHERE name IN ('memory','watches')`);
    // A removed or restricted project can only be recovered as disabled
    // metadata. Keep bindings for projects added after the selected backup.
    stage.exec(`UPDATE main.repos AS r SET enabled=0,perimeter=1 WHERE NOT EXISTS(
      SELECT 1 FROM prior.repos p WHERE p.id=r.id AND p.remote=r.remote AND p.default_branch=r.default_branch
      AND p.perimeter=r.perimeter AND p.enabled=r.enabled AND p.details IS r.details)`);
    stage.exec('INSERT OR IGNORE INTO main.repos SELECT * FROM prior.repos');
    stage.exec(`INSERT INTO main.project_roots SELECT p.* FROM prior.project_roots p
      JOIN main.repos r ON r.id=p.repo_id JOIN prior.repos l ON l.id=r.id
      WHERE l.remote=r.remote AND l.default_branch=r.default_branch AND l.details IS r.details`);
    stage.exec('UPDATE main.access_revision SET epoch=1+max(epoch,(SELECT epoch FROM prior.access_revision))');
  }).immediate();
}
