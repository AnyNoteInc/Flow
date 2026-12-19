import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { authorizeLocalRestore, maintenance } from './maintenance';

const close = vi.fn();
let db: Storage;
let home: string;
let manage: ReturnType<typeof maintenance>;
let confirmation: boolean;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-reset-'));
  for (const dir of ['backups', 'logs', 'state/runs', 'state/electron', 'state/comm-mail-inbox', 'state/comm-mail-outbox',
    'state/comm-receipts', 'state/telegram', 'workflows']) mkdirSync(join(home, dir), { recursive: true });
  db = await openStorage(home, { mode: 'replay', authorizeRestore: authorizeLocalRestore,
    migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  db.setSettings('general', { theme: 'dark' });
  writeFileSync(join(home, 'logs/test.log'), 'keep');
  confirmation = true;
  close.mockClear();
  manage = maintenance(home, db, true, async () => confirmation, close, vi.fn());
});
afterEach(() => {
  db.close();
  rmSync(home, { force: true, recursive: true });
});

it('verifies a distinct backup with the latest WAL, and removes state only after shutdown', async () => {
  const name = await manage.handlers['settings.backup']!();
  db.setSettings('general', { theme: 'light' });
  const result = await manage.handlers['settings.reset']!();
  if (!result.confirmed) throw new Error('Confirmation lost');
  expect(result.backup).not.toEqual(name);
  expect(close).toHaveBeenCalledOnce();
  expect(db.getSettings('general').theme).toBe('light');
  const saved = new Database(join(home, result.backup), { readonly: true });
  try {
    expect(JSON.parse(String(saved.prepare('SELECT value FROM settings').pluck().get())).theme).toBe('light');
    expect(saved.pragma('integrity_check', { simple: true })).toBe('ok');
  } finally { saved.close(); }
  await manage.drain();
  db.close();
  manage.finish();
  expect(readdirSync(join(home, 'state'))).toEqual(['electron']);
  expect(readFileSync(join(home, 'logs/test.log'), 'utf8')).toBe('keep');
  expect(existsSync(join(home, 'flow.db'))).toBe(true);
});

it('keeps the state on refusal, missing backup destination and a non-test profile', async () => {
  confirmation = false;
  await expect(manage.handlers['settings.reset']!()).resolves.toEqual({ confirmed: false });
  confirmation = true;
  rmSync(join(home, 'backups'), { recursive: true });
  await expect(manage.handlers['settings.reset']!()).rejects.toThrow();
  await expect(maintenance(home, db, false, async () => true, close, vi.fn()).handlers['settings.reset']!()).rejects.toThrow();
  expect(close).not.toHaveBeenCalled();
  manage.finish();
  expect(db.getSettings('general').theme).toBe('dark');
  expect(existsSync(join(home, 'state/runtime.db'))).toBe(true);
});

it.each(['backup', 'runs', 'telegram', 'comm-mail-outbox', 'comm-receipts'])('retains state after a %s substitution between confirmation and cleanup', async target => {
  const result = await manage.handlers['settings.reset']!();
  if (!result.confirmed) throw new Error('No backup');
  db.close();
  if (target === 'backup') writeFileSync(join(home, result.backup), 'invalid');
  else {
    renameSync(join(home, 'state', target), join(home, 'old'));
    mkdirSync(join(home, 'state', target));
  }
  expect(() => manage.finish()).toThrow();
  expect(existsSync(join(home, 'state/runtime.db'))).toBe(true);
  expect(existsSync(join(home, 'state/runs'))).toBe(true);
});

it.each(['telegram','comm-mail-inbox','comm-mail-outbox','comm-receipts'])(
  'refuses a linked %s during reset without touching its destination', async target => {
    const folder = join(home,'state',target);
    const marker = join(home,'workflows','unrelated');
    writeFileSync(marker,'keep');
    rmSync(folder,{recursive:true});
    symlinkSync(join(home,'workflows'),folder,process.platform==='win32' ? 'junction' : 'dir');
    await expect(manage.handlers['settings.reset']!()).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    manage.finish();
    expect(readFileSync(marker,'utf8')).toBe('keep');
    expect(existsSync(join(home,'state/runtime.db'))).toBe(true);
  });

it('does not schedule restoration after an account change or for a non-test context', async () => {
  const owner = 'a'.repeat(64);
  db.memory(owner).claim();
  let session = 'first';
  const options = {
    owner: () => owner, session: () => session,
    confirm: vi.fn(async () => { session = 'second'; return true; }),
  };
  const test = maintenance(home, db, true, async () => true, close, vi.fn(), options);
  await test.handlers['settings.backup']!();
  const generation = 0;
  const { path, digest } = (await test.handlers['settings.backups']!({ generation })).entries[0]!;
  const input = { generation, ref: { path, digest } };
  await expect(test.handlers['settings.restore']!(input)).rejects.toThrow();
  expect(options.confirm).toHaveBeenCalledOnce();
  const outside = maintenance(home, db, false, async () => true, close, vi.fn(), options);
  expect(await outside.handlers['settings.backups']!({ generation })).toMatchObject({ entries: [], available: false });
  await expect(outside.handlers['settings.restore']!(input)).rejects.toThrow();
  expect(close).not.toHaveBeenCalled();
  expect(test.resetting()).toBe(false);
});

it('offers recovery only to an isolated temporary training profile', () => {
  expect(authorizeLocalRestore(home, 'replay')).toBe(true);
  expect(authorizeLocalRestore(home, 'live')).toBe(false);
  expect(authorizeLocalRestore(join(home, 'state'), 'replay')).toBe(false);
});
