import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RetiredKind } from '@flow/shared';
import { clearRetiredConnections } from './retired-connections';

let home: string;
let rows: { name: string; kind: RetiredKind }[];
const session = 'a'.repeat(24);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-retired-'));
  rows = [{ name: 'phone', kind: 'telegram' }, { name: 'work-mail', kind: 'exchange' }];
  for (const name of [session, 'notes']) {
    mkdirSync(join(home, 'state', 'telegram', name), { recursive: true });
    writeFileSync(join(home, 'state', 'telegram', name, 'db.sqlite'), 'x');
  }
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const store = { list: () => [...rows], remove: (name: string) => { rows = rows.filter(row => row.name !== name); } };

it('takes the secrets, the rows and the sessions of the removed connections, whether or not a secret is still there', async () => {
  const secrets = new Map([['company.phone.apiHash', 'x'], ['telegram-db.phone', 'x'], ['company.gitlab.token', 'x'], ['company.work-mail.token', 'x']]);
  const vault = { remove: vi.fn(async (name: string) => secrets.delete(name)) };
  expect(await clearRetiredConnections({ home, store, vault })).toBe(0);
  expect(rows).toEqual([]);
  expect(vault.remove.mock.calls.map(([name]) => name)).toEqual(['company.phone.apiHash', 'telegram-db.phone', 'company.work-mail.password']);
  expect([...secrets.keys()]).toEqual(['company.gitlab.token', 'company.work-mail.token']);
  expect(existsSync(join(home, 'state', 'telegram', session))).toBe(false);
  // Only folders TDLib was given are taken, by their name.
  expect(existsSync(join(home, 'state', 'telegram', 'notes', 'db.sqlite'))).toBe(true);
  vault.remove.mockClear();
  expect(await clearRetiredConnections({ home, store, vault })).toBe(0);
  expect(vault.remove).not.toHaveBeenCalled();
});

it('keeps the row of a connection whose secret a locked keychain did not give up, and finishes at the next start', async () => {
  let locked = true;
  const vault = { remove: vi.fn(async (name: string) => { if (locked && name.startsWith('telegram-db.')) throw new Error('Locked'); return true; }) };
  expect(await clearRetiredConnections({ home, store, vault })).toBe(1);
  expect(rows).toEqual([{ name: 'phone', kind: 'telegram' }]);
  locked = false;
  expect(await clearRetiredConnections({ home, store, vault })).toBe(0);
  expect(rows).toEqual([]);
});

it('clears every slot a connection of each kind could have, and asks the keychain nothing without such rows', async () => {
  rows = [['exchange', 'mail'], ['sentry', 'errors'], ['gitlab', 'code'], ['jira', 'tasks'], ['grafana', 'boards'], ['elasticsearch', 'logs'], ['jaeger', 'traces'], ['telegram', 'phone']]
    .map(([kind, name]) => ({ kind: kind as RetiredKind, name: name! }));
  const vault = { remove: vi.fn(async (name: string) => !!name) };
  expect(await clearRetiredConnections({ home, store, vault })).toBe(0);
  expect(vault.remove.mock.calls.map(([name]) => name)).toEqual(['company.mail.password', 'company.errors.token', 'company.code.token',
    'company.tasks.token', 'company.tasks.password', 'company.boards.token', 'company.logs.key', 'company.logs.password', 'company.traces.token',
    'company.phone.apiHash', 'telegram-db.phone']);
  expect(rows).toEqual([]);
});
