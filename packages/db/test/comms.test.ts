import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CommBatch, CommPost } from '@flow/shared';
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
