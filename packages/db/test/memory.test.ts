import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDocument, defaultProcessMemory } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const migrationsFolder = join(import.meta.dirname, '../migrations');
const scope = { kind: 'workflow', key: 'digest' };
const entry = { scope, by: 'analyst', category: 'lesson', text: 'Указать ответственного за проверку.',
  source: { kind: 'run', id: 'PAY-241', internal: false, external: 'yes' }, id: 'm-test',
  pinned: false, expiresAt: null, confirmedBy: 'user', confirmedAt: new Date().toISOString() };
const doc = memoryDocument.parse({ scope, revision: owner, entries: [entry] });
let home: string;
let store: Storage | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-memory-'));
  for (const dir of ['state', 'backups']) mkdirSync(join(home, dir));
});
afterEach(() => { store?.close(); store = undefined; rmSync(home, { recursive: true, force: true }); });
async function open(folder = migrationsFolder, mode: 'live' | 'replay' = 'replay') {
  store?.close();
  store = await openStorage(home, { migrationsFolder: folder, mode });
  return store;
}
it('isolates the index, settings and usage by trusted account and mode, including after reopening', async () => {
  const db = await open();
  expect(() => db.memory(undefined)).toThrow();
  const a = db.memory(owner);
  const b = db.memory(other);
  a.claim();
  expect(() => b.claim()).toThrow();
  a.configure({ ...defaultProcessMemory, budget: 800 });
  a.rebuild([doc]);
  const use = { run: randomUUID(), thread: randomUUID(), id: entry.id, revision: owner };
  expect(() => a.record([{ ...use, revision: other }])).toThrow();
  a.record([use, use]);
  expect(a.list('ОТВЕТСТВ провер')[0]?.lastUsed).toBeTruthy();
  expect(a.used(use.run)).toEqual([entry.id]);
  expect(b.used(use.run)).toEqual([]);
  expect(b.list()).toEqual([]);
  expect(b.settings()).toEqual(defaultProcessMemory);
  expect(() => b.get(entry.id)).toThrow();
  expect(() => b.record([use])).toThrow();
  b.rebuild([{ ...doc, entries: [{ ...doc.entries[0]!, text: 'Другой текст' }] }]);
  expect(a.list('Другой')).toEqual([]);
  a.rebuild([]);
  expect(b.list('Другой')).toHaveLength(1);
  expect((await open()).memory(owner).settings().budget).toBe(800);
  const isolated = (await open(migrationsFolder, 'live')).memory(other);
  expect(isolated.bound()).toBe(false);
  expect(isolated.list()).toEqual([]);
});
it('orders notes by what the query says about them, otherwise pinned and newest first', async () => {
  const index = (await open()).memory(owner);
  const note = (id: string, day: string, text: string, patch: object = {}) => ({ ...entry, id: 'm-' + id, text, confirmedAt: '2026-12-' + day + 'T09:00:00.000Z', ...patch });
  const analyst = { kind: 'agent', key: 'analyst' };
  index.rebuild([
    memoryDocument.parse({ scope: analyst, revision: other, entries: [note('role', '20', 'Сверяй отчёт с задачей.', { scope: analyst })] }),
    memoryDocument.parse({ scope, revision: owner, entries: [note('old', '01', 'Проект Альфа: начали.'), note('first', '18', 'Проект Альфа: согласован отчёт.'),
      note('second', '18', 'Проект Альфа: ждём ответ.'), note('beta', '19', 'Проект Бета: пауза.'), note('kept', '02', 'Сроки идут первыми.', { pinned: true })] }),
  ]);
  const ids = (query?: string, area?: Parameters<typeof index.list>[1]) => index.list(query, area).map(row => row.entry.id.slice(2));
  expect(ids()).toEqual(['kept', 'role', 'beta', 'first', 'second', 'old']);
  expect(ids('какой прогресс по проекту Альфа')).toEqual(['first', 'second', 'old', 'beta']);
  expect(ids('отчеты')).toEqual(['role', 'first']);
  // The area and its key are words of the note as well.
  expect(ids('роли')).toEqual(['role']);
  expect(ids('digest', { kind: 'agent' })).toEqual([]);
  expect(ids('отчёт', { kind: 'workflow', key: 'digest' })).toEqual(['first']);
  expect(ids(undefined, { kind: 'workflow', key: 'other' })).toEqual([]);
  expect(ids('PAY-1')).toEqual([]);
  expect(ids('«»')).toEqual([]);
});
it('upgrades a stage two profile without assigning old rows or losing chat, run, rights or audit', async () => {
  const old = join(home, 'old');
  cpSync(migrationsFolder, old, { recursive: true });
  for (const [area, n] of [['flow', 9], ['runtime', 20]] as const) {
    const file = join(old, area, 'meta/_journal.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.entries = data.entries.slice(0, n);
    writeFileSync(file, JSON.stringify(data));
  }
  const previous = await open(old);
  const thread = randomUUID();
  previous.permissions.set('analyst', 'workflow_get', 'deny');
  previous.setSettings('codex', { slots: 3 });
  const run = previous.runs.enqueue('digest', { source: 'manual', key: 'one', title: 'Сводка',
    project: 'billing-api', time: new Date().toISOString() }, 0, { revision: 1, digest: owner }).run;
  previous.close();
  store = undefined;
  const path = join(home, 'state/runtime.db');
  const state = new Database(path);
  // The store of that time wrote no titles.
  state.prepare("INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at) VALUES(?,?,'replay','chat',?,0,0)").run(thread, owner, '{"kind":"personal"}');
  state.prepare("INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,'user',?,0)").run(randomUUID(), thread, JSON.stringify({ role: 'user', text: 'Срок проверки' }));
  state.exec("INSERT INTO memory_index VALUES('legacy','unknown'); INSERT INTO memory_candidates VALUES('orphan','old','pending')");
  const audit = state.prepare('SELECT * FROM audit_log').all();
  state.close();
  const next = await open();
  expect(next.chats.archive(owner, thread)).toMatchObject({ title: 'Срок проверки', pinned: false, archived: false, messages: [{ text: 'Срок проверки' }] });
  expect(next.runs.get(run.id)).toEqual(run);
  expect(next.permissions.policy('analyst', 'workflow_get')).toBe('deny');
  expect(next.getSettings('codex').slots).toBe(3);
  expect(next.memory(owner).list()).toEqual([]);
  expect(readdirSync(join(home, 'backups'))[0]).toMatch(/^before-migration-/);
  const result = new Database(path, { readonly: true });
  try {
    expect(result.prepare('SELECT * FROM audit_log').all()).toEqual(audit);
    expect(result.prepare('SELECT * FROM memory_candidates').all()).toEqual([]);
    expect(result.pragma('integrity_check', { simple: true })).toBe('ok');
  } finally { result.close(); }
});


it('tracks the exact supplied note through neighboring edits, hiding replacement text after changes', async () => {
  const index = (await open()).memory(owner);
  const run = randomUUID();
  index.rebuild([doc]);
  const commit = index.capture([{ id: entry.id, revision: owner }]);
  index.rebuild([{ ...doc, revision: other, entries: [...doc.entries, { ...doc.entries[0]!, id: 'm-second' }] }]);
  commit(run, randomUUID());
  expect(index.usedEntries(run).map(item => item.entry.id)).toEqual([entry.id]);
  index.rebuild([{ ...doc, revision: other, entries: [{ ...doc.entries[0]!, pinned: true }] }]);
  expect(index.usedEntries(run)[0]?.lastRun).toBe(run);
  expect(index.get(entry.id).lastUsed).not.toBeNull();
  index.rebuild([{ ...doc, revision: 'c'.repeat(64), entries: [{ ...doc.entries[0]!, text: 'Не передавали в тред.' }] }]);
  expect(index.used(run)).toEqual([entry.id]);
  expect(index.usedEntries(run)).toEqual([]);
  expect(index.get(entry.id).lastUsed).toBeNull();
});


it('preserves exact legacy usage stamps on the first re-index', async () => {
  const { createHash } = await import('node:crypto');
  const index = (await open()).memory(owner);
  index.rebuild([doc]);
  const run = randomUUID();
  index.record([{ id: entry.id, revision: owner, run, thread: randomUUID() }]);
  const legacy = new Database(join(home, 'state/runtime.db'));
  try {
    const hash = createHash('sha256').update(JSON.stringify(doc.entries[0])).digest('hex');
    legacy.prepare('UPDATE memory_entries SET stamp=?').run(hash);
    legacy.prepare('UPDATE memory_usage SET stamp=?').run(hash);
  } finally { legacy.close(); }
  index.rebuild([doc]);
  expect(index.usedEntries(run)[0]?.lastRun).toBe(run);
});

it('keeps the notes of one save on one card, decides it once and leaves no text behind', async () => {
  const db = await open(migrationsFolder, 'live');
  const { inbox } = db.memory(owner), conversation = randomUUID();
  const batch = { scope: { kind: 'topic' as const, key: 'pochta' }, title: 'Почта', by: 'chat', expiresAt: null, texts: ['Раз.', 'Два.', 'Три.'],
    source: { kind: 'chat' as const, id: conversation, session: conversation, internal: false, external: 'yes' as const } };
  const id = inbox.proposeBatch(batch)!;
  const [card] = inbox.batches();
  expect(card).toMatchObject({ id, kind: 'memoryBatch', status: 'pending', version: 1, items: [{ id: `m-${id}-1`, text: 'Раз.' }, { text: 'Два.' }, { text: 'Три.' }] });
  // A card with several notes is not a card with one, for this owner or another.
  expect(inbox.list()).toEqual([]);
  expect(() => inbox.batch(randomUUID())).toThrow();
  expect(db.memory(other).inbox.batches()).toEqual([]);
  const receipt = { id, version: 1, digest: card!.digest };
  expect(() => inbox.decideBatch({ ...receipt, digest: other, decision: 'approve' })).toThrow('Stale');
  expect(() => inbox.decideBatch({ ...receipt, decision: 'approve', items: [{ id: 'm-x', text: 'Чужая.' }] })).toThrow('Unknown note');
  expect(() => inbox.finishBatch(id)).toThrow();
  inbox.decideBatch({ ...receipt, decision: 'approve', items: [{ id: `m-${id}-2`, text: 'Два, с правкой.' }] });
  const left = inbox.batch(id);
  expect(left).toMatchObject({ status: 'applying', version: 2, items: [{ text: 'Два, с правкой.' }] });
  expect(inbox.approval(id, left.version, left.digest).confirmedBy).toBe('user');
  expect(() => inbox.decideBatch({ ...receipt, decision: 'approve' })).toThrow('Stale');
  inbox.finishBatch(id);
  const second = inbox.proposeBatch(batch)!;
  inbox.decideBatch({ id: second, version: 1, digest: inbox.batch(second).digest, decision: 'reject' });
  expect(inbox.batches()).toEqual([]);
  db.close();
  store = undefined;
  const state = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try {
    expect(state.prepare('SELECT status,card FROM memory_candidates ORDER BY status').all()).toEqual([{ status: 'accepted', card: null }, { status: 'rejected', card: null }]);
    expect(state.prepare("SELECT action FROM audit_log WHERE action LIKE 'memory.%' ORDER BY id").pluck().all())
      .toEqual(['memory.proposed', 'memory.approve', 'memory.accepted', 'memory.proposed', 'memory.reject']);
    for (const table of ['audit_log', 'inbox_items', 'approvals']) expect(JSON.stringify(state.prepare('SELECT * FROM ' + table).all())).not.toMatch(/Раз\.|Два/);
  } finally { state.close(); }
});

it('audits the process Codex profile and each process memory switch, with a closed list of actions', async () => {
  const db = await open(migrationsFolder, 'live');
  db.trackProcessMemory('memory.processes.login', 'codex-runs');
  db.trackProcessMemory('memory.processes.reset', 'codex-runs');
  db.trackProcessMemory('memory.process.off', 'payment-incident');
  expect(() => db.trackProcessMemory('memory.processes.wipe' as never, 'codex-runs')).toThrow();
  expect(() => db.trackProcessMemory('memory.process.on', '../codex')).toThrow();
  db.close();
  store = undefined;
  const state = new Database(join(home, 'state/runtime.db'), { readonly: true });
  expect(state.prepare("SELECT actor,action,target,fields FROM audit_log WHERE action LIKE 'memory.process%' ORDER BY id").all()).toEqual([
    { actor: 'user', action: 'memory.processes.login', target: 'codex-runs', fields: '[]' },
    { actor: 'user', action: 'memory.processes.reset', target: 'codex-runs', fields: '[]' },
    { actor: 'user', action: 'memory.process.off', target: 'payment-incident', fields: '[]' },
  ]);
  state.close();
});
