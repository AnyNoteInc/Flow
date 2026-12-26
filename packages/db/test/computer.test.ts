import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ComputerReview } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
const migrationsFolder = join(import.meta.dirname, '../migrations');
let home: string, db: Storage;
const open = (folder = migrationsFolder) => openStorage(home, { mode: 'live', migrationsFolder: folder });
const audit = () => {
  const raw = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try { return raw.prepare("SELECT actor,action,target,fields FROM audit_log WHERE action LIKE 'computer.%' ORDER BY rowid").all() as { actor: string; action: string; target: string; fields: string }[]; }
  finally { raw.close(); }
};
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-computer-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const review = (request: ComputerReview['request']): ComputerReview => ({
  id: randomUUID(), version: 1, createdAt: '2026-12-26T10:00:00.000Z', expiresAt: '2026-12-26T10:15:00.000Z', conversation: randomUUID(), request,
});
const app: ComputerReview['request'] = { kind: 'app', app: 'com.apple.mail', name: 'Почта', wants: 'look', purpose: 'Читаю письма' };
const action: ComputerReview['request'] = { kind: 'action', title: 'Удалить два письма', items: ['Счёт', 'Скидка'], app: 'com.apple.mail' };

it('lists the programs the agent asked about and keeps what the person decided about each', () => {
  const store = db.computer;
  expect(store.policy('com.apple.mail')).toBe('ask');
  expect(() => store.setPolicy('com.apple.mail', 'look')).toThrow('Unknown program');
  store.met('com.apple.mail', 'Почта');
  store.met('com.example.Notes', 'Блокнот');
  store.setPolicy('com.apple.mail', 'look');
  // Meeting it again changes the name only.
  store.met('com.apple.mail', 'Mail');
  expect(store.rules()).toEqual([{ app: 'com.apple.mail', name: 'Mail', policy: 'look' }, { app: 'com.example.Notes', name: 'Блокнот', policy: 'ask' }]);
  // There is no rule that lets the agent act without a question.
  expect(() => store.setPolicy('com.apple.mail', 'allow' as never)).toThrow();
  expect(() => store.policy('../mail')).toThrow();
  for (let i = 0; i < 210; i++) store.met('com.example.App' + i, 'Программа ' + i);
  expect(store.rules()).toHaveLength(200);
  expect(store.policy('com.apple.mail')).toBe('look');
});

it('spends a card once, for its owner only, and says nothing of its words in the audit', () => {
  const store = db.computer;
  const first = store.create(owner, review(action));
  expect(store.decide(other, first, 'approve')).toBe(false);
  expect(() => store.decide(owner, first, 'look')).toThrow('Mismatched review');
  expect(() => store.decide(owner, { ...first, computerRequest: { ...first.computerRequest, request: { ...action, items: ['Всё'] } } }, 'approve')).toThrow('Mismatched review');
  expect(store.decide(owner, first, 'approve')).toBe(true);
  expect(store.decide(owner, first, 'reject')).toBe(false);
  const second = store.create(owner, review(app));
  expect(store.decide(owner, second, 'look')).toBe(true);
  const rows = audit();
  expect(rows.map(row => row.action)).toEqual(['computer.review.created', 'computer.review.approved', 'computer.review.created', 'computer.review.look']);
  expect(JSON.stringify(rows)).not.toMatch(/Счёт|Скидка|письма/);
});

it('ends the cards a restart leaves', async () => {
  db.computer.create(owner, review(app));
  expect(db.computer.recover()).toBe(1);
  db.close();
  db = await open();
  expect(db.computer.recover()).toBe(0);
});

it('marks a session that holds outside data for good, and goes on with sessions of the former kinds', async () => {
  const id = randomUUID(), message = [{ role: 'user' as const, text: 'Что нового в задачах?' }];
  db.chats.store(owner, id, { kind: 'mcp' }, message, { memory: false });
  // The former kinds continue as the ordinary chat; nothing else changes its route.
  db.chats.store(owner, id, { kind: 'personal' }, message, { memory: true, external: true });
  expect(() => db.chats.store(owner, id, { kind: 'mcp' }, message, { memory: true })).toThrow('Stale thread');
  expect(db.chats.archive(owner, id).route).toEqual({ kind: 'personal' });
  expect(db.chats.continuation(owner, id)).toMatchObject({ memory: false, external: true });
  db.chats.remember(owner, id, { memory: true });
  expect(db.chats.continuation(owner, id)).toMatchObject({ memory: false, external: true });
});

it('marks the sessions earlier builds left without memory', async () => {
  db.close();
  rmSync(home, { recursive: true, force: true });
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  // The migrations as the released build had them.
  const earlier = join(home, 'earlier');
  cpSync(migrationsFolder, earlier, { recursive: true });
  for (const [part, last] of [['runtime', '0038_browser_steps'], ['flow', '0024_local_branches']] as const) {
    const file = join(earlier, part, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(file, 'utf8')) as { entries: { tag: string }[] };
    journal.entries = journal.entries.slice(0, journal.entries.findIndex(entry => entry.tag === last) + 1);
    writeFileSync(file, JSON.stringify(journal));
  }
  db = await open(earlier);
  db.close();
  const raw = new Database(join(home, 'state/runtime.db'));
  const add = raw.prepare("INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at,memory) VALUES(?,?,'live','chat',?,1,1,?)");
  const say = raw.prepare("INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,'user',?,1)");
  const saved = [['mcp', 0], ['personal', 0], ['personal', 1], ['design', 0]].map(([kind, memory]) => {
    const id = randomUUID();
    add.run(id, owner, JSON.stringify({ kind }), memory);
    say.run(randomUUID(), id, JSON.stringify({ role: 'user', text: 'Вопрос' }));
    return id;
  });
  raw.close();
  db = await open();
  expect(saved.map(id => db.chats.continuation(owner, id).external)).toEqual([true, true, undefined, undefined]);
});
