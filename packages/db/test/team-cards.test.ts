import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { TeamInboxItem } from '@flow/shared';
import { openStorage, teamCardDigest, TeamCursorChanged, type Storage } from '../src/index.js';

const migrations = join(import.meta.dirname, '..', 'migrations');
const server = '0b6f3a52-6a1d-4c7e-9a3f-2d5e8c1b4a70';
const other = '5a1c2e3d-4b6f-4a7e-8c9d-0e1f2a3b4c5d';
let home: string;
let db: Storage;

function card(sequence: number, patch: Partial<TeamInboxItem> = {}): TeamInboxItem {
  const base = {
    id: '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a9f', runId: '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a', title: 'Одобрение на стенде',
    createdAt: '2026-12-19T09:00:00.000Z', version: 1, status: 'pending' as const,
    content: { kind: 'report' as const, workflow: 'Одобрение на стенде', step: 'Сводка агента', report: 'Ошибок не найдено.' },
    ...patch,
  };
  return { ...base, digest: teamCardDigest(base), location: 'team', server, sequence };
}
const open = async () => { db = await openStorage(home, { mode: 'replay', migrationsFolder: migrations }); };

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-team-cards-'));
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('stores a team page once with its cursor and keeps it across restarts', async () => {
  const first = card(3);
  expect(db.teamCards.accept(server, 0, { items: [first], next: 3, more: false })).toEqual([first]);
  // The same page again: the cursor has moved, so it is refused and nothing is duplicated.
  expect(() => db.teamCards.accept(server, 0, { items: [first], next: 3, more: false })).toThrow(TeamCursorChanged);
  db.close();
  await open();
  expect(db.teamCards.cursor(server)).toBe(3);
  expect(db.teamCards.list(server)).toEqual([first]);
  expect(db.teamCards.cursor(other)).toBe(0);
  expect(db.teamCards.list(other)).toEqual([]);

  // A newer copy of the card replaces the old one; an older copy never does.
  const decided = card(5, { version: 2, status: 'approved' });
  expect(db.teamCards.decided(server, decided, 'approve')).toBe(true);
  expect(db.teamCards.accept(server, 3, { items: [], next: 3, more: false })).toEqual([]);
  expect(db.teamCards.accept(server, 3, { items: [decided], next: 5, more: false })).toEqual([]);
  expect(db.teamCards.get(server, first.id)).toEqual(decided);
  expect(db.teamCards.decided(server, first, 'approve')).toBe(false);
  expect(db.teamCards.get(server, first.id)?.status).toBe('approved');
});

it('refuses cards for another server, forged digests and pages that go back', () => {
  expect(() => db.teamCards.accept(server, 0, { items: [{ ...card(1), server: other }], next: 1, more: false })).toThrow('Invalid team card');
  expect(() => db.teamCards.accept(server, 0, { items: [{ ...card(1), title: 'Другое' }], next: 1, more: false })).toThrow('Invalid team card');
  expect(() => db.teamCards.accept(server, 2, { items: [card(4)], next: 4, more: false })).toThrow(TeamCursorChanged);
  db.teamCards.accept(server, 0, { items: [card(4)], next: 4, more: false });
  expect(() => db.teamCards.accept(server, 4, { items: [], next: 2, more: false })).toThrow('Invalid team page');
  expect(() => db.teamCards.accept(server, 4, { items: [card(4, { version: 2 })], next: 4, more: false })).toThrow('Invalid team page');
  expect(db.teamCards.cursor(server)).toBe(4);
  expect(db.teamCards.list(server)).toHaveLength(1);
});
