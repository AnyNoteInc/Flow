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

it('keeps the deployment mode with a token reference only and falls back to Solo on a damaged row', async () => {
  expect(db.team.get()).toEqual({ mode: 'solo', server: null, device: null });
  const device = { id: '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f', server, credential: '${secret:team-device}' };
  db.team.set({ mode: 'team', server: 'https://127.0.0.1:8788/', device }, 'team.enrolled');
  expect(() => db.team.set({ mode: 'team', server: 'https://127.0.0.1:8788/', device: { ...device, credential: 'flt_' + 'x'.repeat(43) } },
    'team.enrolled')).toThrow();
  db.close();
  await open();
  expect(db.team.get()).toEqual({ mode: 'team', server: 'https://127.0.0.1:8788/', device });
  expect(db.settingsRevision()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'team' })]));
});

it('lists every pending card and the latest decided ones, and keeps a bounded history', () => {
  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  let after = 0;
  for (let page = 0; page < 13; page++) {
    const items = Array.from({ length: 50 }, (_, i) => {
      const n = page * 50 + i + 1;
      return card(n, { id: id(n), runId: id(n), ...(n % 50 === 0 ? {} : { status: 'approved' as const, version: 2 }) });
    });
    db.teamCards.accept(server, after, { items, next: items.at(-1)!.sequence, more: page < 12 });
    after = items.at(-1)!.sequence;
  }
  const listed = db.teamCards.list(server);
  expect(listed.filter(item => item.status === 'pending')).toHaveLength(13);
  expect(listed.filter(item => item.status !== 'pending')).toHaveLength(100);
  expect(listed.at(-1)!.sequence).toBe(650);
  expect(listed.every((item, i) => i === 0 || item.sequence > listed[i - 1]!.sequence)).toBe(true);
  // The oldest decided cards are gone, the pending ones stay.
  expect(db.teamCards.get(server, id(1))).toBeUndefined();
  expect(db.teamCards.get(server, id(50))?.status).toBe('pending');
  expect(db.teamCards.get(server, id(649))?.status).toBe('approved');
});
