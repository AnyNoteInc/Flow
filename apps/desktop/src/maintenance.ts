import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pruneEvidence } from '@flow/screen';
import type { Storage } from '@flow/db';
import { settingsDefaults, runsForever, type BackupEntry, type ExecutionMode, type RequestResult } from '@flow/shared';
import type { Handlers } from './gateway';

const files = ['runtime.db', 'runtime.db-wal', 'runtime.db-shm', 'runtime.db-journal'];
const folders = ['runs', 'browser', 'codex', 'codex-runs', 'codex-profile', 'n8n', 'mail',
  'comm-receipts', 'comm-mail-outbox', 'comm-mail-inbox', 'telegram'];

export function temporaryProfile(home: string) {
  const path = realpathSync(home);
  return lstatSync(home).isDirectory() && realpathSync(tmpdir()) === dirname(path) &&
    /^flow-[a-z0-9]+-[a-zA-Z0-9]{6}$/.test(basename(path));
}

/** Recordings never reach a real folder. Outside the training profile the folder is the person's own (S8-13). */
function maintainable(home: string, mode: ExecutionMode) {
  return mode === 'replay' ? temporaryProfile(home) : lstatSync(home).isDirectory();
}
export function authorizeLocalRestore(home: string, mode: ExecutionMode) {
  try { return maintainable(home, mode); } catch { return false; }
}

function identity(path: string) {
  const info = lstatSync(path);
  if (!info.isDirectory()) throw new Error('Unsafe directory');
  return [info.dev, info.ino].join('.');
}

// Keep the Electron lock in place. Move only owned data after the utility
// processes, n8n, file streams and both databases have closed successfully.
function plan(home: string, mode: ExecutionMode) {
  const state = join(home, 'state');
  const rootId = identity(home);
  const stateId = identity(state);
  const members = new Map(folders.map(name => {
    const path = join(state, name);
    return [name, lstatSync(path, { throwIfNoEntry: false }) ? identity(path) : null];
  }));
  function check() {
    if (identity(home) !== rootId || identity(state) !== stateId || !maintainable(home, mode))
      throw new Error('Replaced state');
    for (const name of [...files, ...folders]) {
      const stat = lstatSync(join(state, name), { throwIfNoEntry: false });
      if (folders.includes(name) && (stat ? identity(join(state, name)) : null) !== members.get(name))
        throw new Error('Replaced directory');
      if (stat && (files.includes(name) ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
        throw new Error('Untrusted state');
    }
  }
  check();
  const database = lstatSync(join(state, 'runtime.db'));
  return () => {
    check();
    const current = lstatSync(join(state, 'runtime.db'));
    if (database.dev !== current.dev || database.ino !== current.ino) throw new Error('Database changed');
    const staging = mkdtempSync(join(state, '.reset-'));
    const moved: string[] = [];
    try {
      for (const name of [...files, ...folders]) {
        if (!lstatSync(join(state, name), { throwIfNoEntry: false })) continue;
        renameSync(join(state, name), join(staging, name));
        moved.push(name);
      }
    } catch (error) {
      for (const name of moved.reverse()) renameSync(join(staging, name), join(state, name));
      throw error;
    }
    rmSync(staging, { recursive: true, maxRetries: 4 });
  };
}

export function backupSeal(home: string, path: string) {
  const folder = identity(join(home, 'backups'));
  const file = join(home, path);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe snapshot');
  return [folder, stat.ino, stat.dev, createHash('sha256').update(readFileSync(file)).digest('hex')].join('/');
}

export function maintenance(home: string, db: Storage, confirm: () => Promise<boolean>,
  close: () => void, failure: () => void, restore?: {
    owner(generation: number): string | undefined;
    session(): string | undefined;
    confirm(copy: BackupEntry): Promise<boolean>;
  }) {
  const { mode } = db.runs;
  const allowed = authorizeLocalRestore(home, mode);
  let pending: Promise<unknown> | undefined;
  let cleaning: Promise<void> = Promise.resolve();
  let commit: (() => void) | undefined;
  function exclusive<T>(run: () => Promise<T>) {
    if (pending || commit) throw new Error('Operation in progress');
    const action = run().finally(() => { pending = undefined; });
    pending = action;
    return action;
  }
  function verifiedOwner(generation: number) {
    const owner = restore?.owner(generation);
    return allowed && owner && db.memory(owner).bound() && restore?.session() ? owner : undefined;
  }
  const handlers: Handlers = {
    'settings.backups': ({ generation }) => db.restoreChoices(!!verifiedOwner(generation)),
    'settings.restore': ({ generation, ref }) => exclusive(async (): Promise<RequestResult<'settings.restore'>> => {
      const owner = verifiedOwner(generation);
      const session = restore?.session();
      if (!owner || !restore || !session) throw new Error('Recovery unavailable');
      const selected = db.restoreChoices(true).entries.find(row => row.path === ref.path && row.digest === ref.digest);
      if (!selected) throw new Error('Missing recovery receipt');
      const check = () => {
        if (verifiedOwner(generation) !== owner || restore.session() !== session || !maintainable(home, mode) ||
            db.verifyCopy(ref.path) !== ref.digest) throw new Error('Changed recovery context');
      };
      if (!await restore.confirm(selected)) return { confirmed: false };
      check();
      const backup = await db.snapshot('before-restore');
      check();
      commit = db.prepareRestore(ref, backup);
      close();
      return { confirmed: true, backup };
    }),
    'settings.storage': () => {
      const data = { ...settingsDefaults.data, ...db.getSettings('data') };
      return { resetAvailable: allowed, ...db.backups(), workspace: data.workspace, runRetentionDays: data.runRetentionDays };
    },
    'settings.backup': () => exclusive(() => db.snapshot('manual')),
    'settings.reset': () => exclusive(async (): Promise<RequestResult<'settings.reset'>> => {
      if (!allowed) throw new Error('Unknown profile');
      if (!await confirm()) return { confirmed: false };
      const reset = plan(home, mode);
      const backup = await db.snapshot('before-reset');
      db.verifyCopy(backup);
      const seal = backupSeal(home, backup);
      commit = () => {
        if (seal !== backupSeal(home, backup)) throw new Error('Snapshot missing');
        reset();
      };
      close();
      return { confirmed: true, backup };
    }),
  };
  return {
    handlers, exclusive,
    resetting: () => !!commit,
    collect() {
      if (commit) return;
      const days = db.getSettings('data').runRetentionDays ?? runsForever;
      if (days >= runsForever) return;
      const before = Date.now() - days * 86_400_000;
      const ids = db.expiredEvidence(before);
      db.runs.prune(before);
      cleaning = cleaning.then(() => pruneEvidence(home, ids)).catch(failure);
    },
    async drain() { await Promise.allSettled([pending, cleaning]); },
    finish() { commit?.(); },
  };
}
