import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CommBatch, CommPost, CommDetail } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const migrations = join(import.meta.dirname, '..', 'migrations');
const key = { channel: 'mattermost', connection: 'work' } as const;
const post: CommPost = {
  target: { ...key, room: 'dev', space: 'channel', root: '31', sender: 'user' },
  text: 'Получен вопрос', externalId: '32', author: 'Иван', actor: 'ivan',
  at: 1000, revision: 1, subject: 'Срок проверки', kind: 'message', self: false,
};
const packet = (after: number, ...posts: CommPost[]): CommBatch => ({
  ...key, after, posts, next: after + 1, baseline: after === 0, subscription: randomUUID(), batch: randomUUID(),
});
let home: string;
let db: Storage;
const file = () => new Database(join(home, 'state/runtime.db'));
async function start(migrationsFolder = migrations) {
  db?.close();
  db = await openStorage(home, { migrationsFolder, mode: 'replay' });
  return db.comms(owner);
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-comms-'));
  for (const name of ['backups','state']) mkdirSync(join(home,name));
});
afterEach(() => {
  db?.close();
  rmSync(home, { recursive: true, force: true });
});

it('commits an inbound message, pending work and the cursor once across restarts', async () => {
  const store = await start();
  store.ingest(packet(0));
  const [id] = store.ingest(packet(1, post));
  for (let i=0; i<300; i++) expect(store.ingest(packet(1, post))).toEqual([]);
  expect(store.ingest(packet(2,post))).toEqual([]);
  expect(store.get(id!).posts).toEqual([post]);
  expect(db.chats.list(owner)).toEqual([]);
  expect(() => db.chats.archive(owner,id!)).toThrow();
  const second = db.comms(other);
  expect(() => second.get(id!)).toThrow();
  expect(second.cursor(key)).toBe(0);
  second.ingest(packet(0));
  expect(second.ingest(packet(1,post))[0]).not.toBe(id);
  const reopened = await start();
  expect(reopened.get(id!).posts).toEqual([post]);
  expect(reopened.cursor(key)).toBe(3);
  expect(reopened.cursor({ ...key, connection: 'home' })).toBe(0);
  const runtime = file();
  expect(runtime.prepare('SELECT count(*) FROM comm_incoming WHERE processed=0').pluck().get()).toBe(2);
  runtime.close();
});

it('ignores replayed edits and never resurrects a deleted message', async () => {
  const store = await start();
  const [id] = store.ingest(packet(0,post));
  expect(store.get(id!).status).toBe('info');
  store.ingest(packet(1, { ...post, revision: 2, text: 'Уточнение' }));
  expect(store.get(id!).posts.map(p => p.text)).toEqual(['Уточнение']);
  store.ingest(packet(2, { ...post, revision: 3, kind: 'deleted', text: 'Удалено' }));
  expect(store.ingest(packet(3, post))).toEqual([]);
  expect(store.ingest(packet(4, { ...post, revision: 4 }))).toEqual([]);
  expect(store.get(id!).status).toBe('removed');
  expect(store.get(id!).posts[0]?.revision).toBe(3);
});

it('rolls the entire batch back on conflict or failure to store the cursor', async () => {
  const store = await start();
  store.ingest(packet(0));
  expect(() => store.ingest(packet(1, post, { ...post, text: 'Подмена' }))).toThrow();
  expect(store.cursor(key)).toBe(1);
  const raw = file();
  raw.exec("CREATE TRIGGER stop BEFORE UPDATE ON connector_cursors BEGIN SELECT RAISE(ABORT,'offline'); END;");
  expect(() => store.ingest(packet(1,post))).toThrow('offline');
  expect(raw.prepare('SELECT count(*) FROM comm_incoming').pluck().get()).toBe(0);
  expect(store.list({ generation: 1 }, () => true).rows).toEqual([]);
  raw.exec('DROP TRIGGER stop');
  raw.close();
  expect(store.ingest(packet(1,post))).toHaveLength(1);
  expect(() => store.ingest(packet(3,post))).toThrow();
  expect(() => store.ingest(packet(1, { ...post, actor: 'other' }))).toThrow();
});

it('paginates only accessible conversations and isolates opaque cursors', async () => {
  const store = await start();
  if (post.target.channel !== 'mattermost') throw new Error();
  const target = post.target;
  const entries = ['a','b','c'].map(root => ({ ...post, target: { ...target, root }, externalId: root }));
  store.ingest(packet(0));
  store.ingest(packet(1,...entries));
  const query = { generation: 1, limit: 1 };
  const page = store.list(query, () => true);
  expect(page.counts.mattermost).toBe(3);
  expect(page.rows[0]?.id).toBe(page.next);
  expect(() => store.list({ ...query, before: page.next! }, () => false)).toThrow();
  const next = store.list({ ...query, before: page.next! }, () => true);
  expect(next.rows[0]?.id).not.toBe(page.next);
  expect(() => db.comms(other).list({ ...query, before: page.next! }, () => true)).toThrow();
});

it('migrates the stage three profile without adopting unowned threads', async () => {
  const prior = join(home,'stage3');
  cpSync(migrations,prior,{ recursive: true });
  for (const [name,length] of [['flow',16],['runtime',25]] as const) {
    const path = join(prior,name,'meta/_journal.json');
    const journal = JSON.parse(readFileSync(path,'utf8'));
    journal.entries = journal.entries.slice(0,length);
    writeFileSync(path,JSON.stringify(journal));
  }
  await start(prior);
  const chat = randomUUID();
  db.chats.store(owner,chat,{ kind: 'personal' },[{ role: 'user', text: 'Личное' }]);
  db.setSettings('codex',{ slots: 4 });
  const old = file();
  old.prepare('INSERT INTO threads(id,source,created_at) VALUES (?,?,0)').run(randomUUID(),'mail');
  old.close();
  const current = await start();
  expect(db.chats.archive(owner,chat).messages[0]?.text).toBe('Личное');
  expect(current.list({generation:0}, () => true).rows).toEqual([]);
  expect(db.getSettings('codex').slots).toBe(4);
  expect(readdirSync(join(home,'backups')).some(name => name.startsWith('before-migration-'))).toBe(true);
  const upgraded = file();
  expect(upgraded.pragma('integrity_check',{ simple: true })).toBe('ok');
  expect(upgraded.pragma('foreign_key_check')).toEqual([]);
  expect(upgraded.prepare("SELECT count(*) FROM audit_log WHERE action='settings.changed'").pluck().get()).toBe(1);
  upgraded.close();
});

it('starts without read access and rejects a stale re-enable even for the same owner', async () => {
  const store = await start();
  const initial = store.access(key);
  expect(initial.enabled).toBe(false);
  const enabled = { ...initial, enabled: true, allowReply: true };
  store.configure(enabled);
  expect(store.access(key)).toEqual({ ...enabled, revision: 1 });
  expect(db.comms(other).access(key)).toEqual(initial);
  store.configure({ ...initial, revision: 1 });
  expect(() => store.configure(enabled)).toThrow();
  expect(store.access(key)).toEqual({ ...initial, revision: 2 });
});

it('never replaces a more recent conversation or a revoked grant with a late model reply', async () => {
  const store = await start();
  store.configure({ ...store.access(key), enabled: true, allowReply: true });
  store.ingest(packet(0));
  store.ingest(packet(1, post));
  const first = store.nextAnalysis(() => true)!;
  const analysis = { group: 'draft', draft: 'Готово.', urgent: false, reason: 'Вопрос о сроке.' } as const;
  store.ingest(packet(2, { ...post, externalId: '33', at: 2000, text: 'А если позже?' }));
  expect(store.analyzed(first, analysis)).toBe(false);
  const second = store.nextAnalysis(() => true)!;
  expect(second.source).not.toEqual(first.source);
  store.configure({ ...store.access(key), enabled: false, allowReply: false });
  expect(store.nextAnalysis(() => true)).toBeUndefined();
  expect(store.analyzed(second, analysis)).toBe(false);
  store.configure({ ...store.access(key), enabled: true });
  expect(store.analyzed(second, analysis)).toBe(false);
  const third = store.nextAnalysis(() => true)!;
  expect(store.analyzed(third, analysis)).toBe(true);
  expect(store.analyzed(third, analysis)).toBe(false);
  expect(store.get(first.id)).toMatchObject({ status: 'draft', draft: analysis.draft, source: second.source });
});

const allowed = () => true;
const ref = ({ id, version, digest }: CommDetail) => ({ id, version, digest });
async function prepared() {
  const store = await start();
  store.configure({ ...store.access(key), enabled: true, allowReply: true });
  store.ingest(packet(0));
  const [id] = store.ingest(packet(1, post));
  store.analyzed(store.get(id!), { group: 'draft', draft: 'Завтра.', urgent: true, reason: 'Спросили о сроке.' });
  return { store, initial: store.get(id!) };
}
it('binds every decision to its exact snapshot, atomically enqueues once, and rejects two open windows', async () => {
  const { store, initial } = await prepared();
  const edit = { ...ref(initial), decision: 'edit', text: 'До пятницы.' } as const;
  const next = store.decide(edit, allowed);
  expect(next.draft).toBe(edit.text);
  expect(next.version).toBe(initial.version + 1);
  expect(() => store.decide(edit, allowed)).toThrow();
  expect(() => store.decide({ ...ref(initial), decision: 'approve' }, allowed)).toThrow();
  const approve = { ...ref(next), decision: 'approve' } as const;
  expect(() => store.decide(approve, () => false)).toThrow();
  expect(() => db.comms(other).decide(approve, allowed)).toThrow();
  const sql = file();
  try {
    expect(sql.prepare('SELECT count(*) FROM comm_outbox').pluck().get()).toBe(0);
    const queued = store.decide(approve, allowed);
    expect(queued.approvedDigest).toBe(next.digest);
    expect(queued.draft).toBe(edit.text);
    expect(() => store.decide(approve, allowed)).toThrow();
    expect(sql.prepare('SELECT count(*) FROM inbox_items').pluck().get()).toBe(1);
    expect(sql.prepare('SELECT operation FROM comm_outbox').pluck().all()).toEqual([queued.operation]);
    const saved = sql.prepare<[], { decision: string; digest: string; version: number; snapshot: string }>(
      'SELECT * FROM approvals ORDER BY rowid').all();
    expect(saved.map(r => r.decision)).toEqual(['edit', 'approve']);
    for (const [i, row] of saved.entries()) {
      const expected = [initial,next][i]!;
      expect(row.version).toBe(expected.version);
      expect(row.digest).toBe(expected.digest);
      expect(createHash('sha256').update(row.snapshot).digest('hex')).toBe(row.digest);
      expect(JSON.parse(row.snapshot)[3].draft).toBe(expected.draft);
    }
    expect(sql.prepare("SELECT count(*) FROM audit_log WHERE action='comm.approve'").pluck().get()).toBe(1);
  } finally { sql.close(); }
});
it('rechecks rights and preserves the human draft for comparison after a change', async () => {
  const { store, initial } = await prepared();
  const edited = store.decide({ ...ref(initial), decision: 'edit', text: 'Завтра до обеда.' }, allowed);
  store.ingest(packet(2, { ...post, at: 2500, externalId: '35', text: 'Можно точнее?' }));
  const review = store.get(initial.id);
  expect(review).toMatchObject({ status: 'review', draft: edited.draft, previous: { text: post.text, source: initial.source } });
  for (const version of [edited, review]) expect(() => store.decide({ ...ref(version), decision: 'approve' }, allowed)).toThrow();
  const current = store.decide({ ...ref(review), decision: 'edit', text: 'Завтра в 10.' }, allowed);
  store.configure({ ...store.access(key), allowReply: false });
  expect(() => store.decide({ ...ref(current), decision: 'approve' }, allowed)).toThrow();
  const readOnly = store.get(initial.id);
  expect(() => store.decide({ ...ref(readOnly), decision: 'approve' }, allowed)).toThrow();
  const closed = store.decide({ ...ref(readOnly), decision: 'reject' }, allowed);
  expect(closed.status).toBe('rejected');
  expect(() => store.decide({ ...ref(closed), decision: 'approve' }, allowed)).toThrow();
  expect(store.list({ generation: 1 }, allowed).pending).toBe(0);
});
it('rolls back an approval if queue persistence fails, and voids queued work on revoke', async () => {
  const { store, initial } = await prepared();
  const approve = { ...ref(initial), decision: 'approve' } as const;
  const sql = file();
  try {
    sql.exec("CREATE TRIGGER stop_before_queue BEFORE INSERT ON comm_outbox BEGIN SELECT RAISE(ABORT,'fault'); END");
    expect(() => store.decide(approve, allowed)).toThrow();
    expect(store.get(initial.id).digest).toBe(initial.digest);
    expect(sql.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0);
    sql.exec('DROP TRIGGER stop_before_queue');
    store.decide(approve, allowed);
    store.configure({ ...store.access(key), enabled: false, allowReply: false });
    store.configure({ ...store.access(key), enabled: true, allowReply: true });
    expect(store.get(initial.id).status).toBe('review');
    expect(sql.prepare('SELECT state FROM comm_outbox').pluck().get()).toBe('void');
  } finally { sql.close(); }
});

it('invalidates the exact recipient when a reply changes the target in the same mail chain', async () => {
  const store = await start();
  const mail = { channel: 'mail', connection: 'letters' } as const;
  store.configure({ ...store.access(mail), enabled: true, allowReply: true });
  store.ingest({ ...packet(0), ...mail });
  const target = { ...mail, mailbox: 'me@example.invalid', from: 'me@example.invalid', recipient: 'first@example.invalid',
    subject: post.subject, chain: 'question@example.invalid', parent: 'question@example.invalid', references: [] };
  const initial = { ...post, kind: 'manual' as const, target, externalId: target.parent };
  const [id] = store.ingest({ ...packet(1, initial), ...mail });
  const saved = store.decide({ ...ref(store.get(id!)), decision: 'edit', text: 'Проверили.' }, allowed);
  const approve = { ...ref(saved), decision: 'approve' } as const;
  store.decide(approve, allowed);
  const next = { ...target, recipient: 'second@example.invalid', parent: 'reply@example.invalid', references: [target.parent] };
  store.ingest({ ...packet(2, { ...initial, actor: 'second', at: post.at+1, target: next, externalId: next.parent }), ...mail });
  const current = store.get(id!);
  expect(current).toMatchObject({ status: 'review', draft: saved.draft, target: next, previous: { target } });
  expect(() => store.decide(approve, allowed)).toThrow();
  expect(() => store.decide({ ...ref(current), decision: 'approve' }, allowed)).toThrow();
  const sql = file();
  try { expect(sql.prepare('SELECT state FROM comm_outbox').pluck().get()).toBe('void'); }
  finally { sql.close(); }
});
