import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commThreadKey, messageWatch } from '@flow/shared';
import type { CommBatch, CommPost, CommDetail } from '@flow/shared';
import { audiences, openStorage, type Storage } from '../src/index.js';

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
  db.setSettings('codex',{ slots: 4 });
  const old = file();
  old.prepare('INSERT INTO threads(id,source,created_at) VALUES (?,?,0)').run(randomUUID(),'mail');
  // The store of that time wrote no titles.
  old.prepare("INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at) VALUES(?,?,'replay','chat',?,0,0)").run(chat, owner, '{"kind":"personal"}');
  old.prepare("INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,'user',?,0)").run(randomUUID(), chat, JSON.stringify({ role: 'user', text: 'Личное' }));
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

it('replays only a receipt lookup after a crash and counts its echo once', async () => {
  const { store, initial } = await prepared();
  const approve = { ...ref(initial), decision: 'approve' } as const;
  const { operation } = store.decide(approve,allowed);
  const restarted = await start();
  expect(restarted.outbox.pending()).toEqual([operation]);
  expect(db.comms(other).outbox.pending()).toEqual([]);
  const first = restarted.outbox.claim(operation!, allowed)!;
  expect(first).toMatchObject({ action: 'deliver', job: { operation, digest: initial.digest, text: initial.draft } });
  const receipt = { ...ref(initial), operation: operation!, digest: initial.digest, target: post.target, message: 'ack', at: 3000 };
  const valid = { operation: operation!, digest: initial.digest, target: post.target, message: 'ack', at: 3000 };
  const after = await start();
  expect(after.outbox.claim(operation!, allowed)).toEqual({ ...first, action: 'lookup' });
  expect(() => after.outbox.settle(operation!, { ...valid, digest: '0'.repeat(64) })).toThrow();
  expect(() => after.outbox.settle(operation!, { ...valid, operation: randomUUID() })).toThrow();
  expect(() => after.outbox.settle(operation!, { ...valid, target: { ...key, sender: 'user', space: 'channel', room: 'else', root: '31' } })).toThrow();
  expect(() => after.outbox.settle(operation!, receipt)).toThrow();
  expect(after.outbox.settle(operation!, 'unknown').status).toBe('unknown');
  expect(after.outbox.pending()).toEqual([]);
  expect(() => after.decide(approve, allowed)).toThrow();
  expect(after.outbox.claim(operation!, allowed)?.action).toBe('lookup');
  const delivered = after.outbox.settle(operation!, valid);
  expect(delivered.status).toBe('sent');
  expect(delivered.receipt).toEqual(valid);
  expect(delivered.posts.at(-1)).toMatchObject({ operation, self: true, text: initial.draft });
  expect(after.ingest(packet(2, delivered.posts.at(-1)!))).toEqual([]);
  expect(after.get(initial.id).posts).toHaveLength(2);
  expect(() => after.outbox.settle(operation!,valid)).toThrow();
});
it('requires a new decision after a provider refusal and cannot reuse old operations', async () => {
  const { store, initial } = await prepared();
  const first = store.decide({ ...ref(initial), decision: 'approve' }, allowed);
  store.outbox.claim(first.operation!, allowed);
  const refused = store.outbox.settle(first.operation!, 'failed');
  expect(refused.status).toBe('failed');
  expect(store.outbox.pending()).toEqual([]);
  expect(() => store.outbox.claim(first.operation!, allowed)).toThrow();
  const second = store.decide({ ...ref(refused), decision: 'approve' }, allowed);
  expect(second.operation).not.toEqual(first.operation);
  expect(store.outbox.pending()).toEqual([second.operation]);
});
it('revalidates the queued text against the append-only decision immediately before dispatch', async () => {
  const { store, initial } = await prepared();
  const approved = store.decide({ ...ref(initial), decision: 'approve' }, allowed);
  const sql = file();
  try {
    sql.prepare("UPDATE threads SET comm_state=json_set(comm_state,'$.draft','Иначе') WHERE id=?").run(initial.id);
    expect(store.outbox.claim(approved.operation!, allowed)).toBeUndefined();
    expect(store.outbox.pending()).toEqual([]);
    expect(store.get(initial.id).status).toBe('review');
  } finally { sql.close(); }
});

it('reconciles an earlier delivery while keeping the later question open for review', async () => {
  const { store, initial } = await prepared();
  const op = store.decide({ ...ref(initial), decision: 'approve' }, allowed).operation!;
  store.outbox.claim(op, allowed);
  store.outbox.settle(op, 'unknown');
  store.ingest(packet(2, { ...post, at: 4000, externalId: '37', text: 'А после обеда?' }));
  const newer = store.get(initial.id);
  expect(newer).toMatchObject({ status: 'unknown', operation: op, previous: { text: post.text } });
  expect(store.outbox.claim(op, allowed)?.action).toBe('lookup');
  const current = store.outbox.settle(op, {
    operation: op, digest: initial.digest, target: post.target, message: 'ack', at: 3000,
  });
  expect(current).toMatchObject({ status: 'review', draft: initial.draft, excerpt: 'А после обеда?' });
  expect(current.receipt).toBeUndefined();
  expect(current.posts.filter(p => p.self)).toHaveLength(1);
});

it('coalesces a provider echo arriving before the receipt even with a different display timestamp', async () => {
  const { store, initial } = await prepared();
  const operation = store.decide({ ...ref(initial), decision: 'approve' }, allowed).operation!;
  store.outbox.claim(operation, allowed);
  const echo = { ...post, externalId: 'ack', actor: 'me', author: 'Пользователь', self: true, operation,
    text: initial.draft!, at: 2222 };
  expect(store.ingest(packet(2,echo))).toEqual([]);
  const sent = store.outbox.settle(operation, { operation, digest: initial.digest, target: post.target, message: 'ack', at: 2221 });
  expect(sent.status).toBe('sent');
  expect(sent.posts.filter(p => p.self)).toHaveLength(1);
  expect(store.outbox.pending()).toHaveLength(0);
});

it('enforces independent account and chat windows at approval and claim, persisting provider pauses on re-entry', async () => {
  let store = await start();
  const profile = { channel: 'telegram', connection: 'test' } as const;
  const policy = { account: { max: 2, windowMs: 100 }, chat: { max: 1, windowMs: 300 } };
  store.configure({ ...store.access(profile), enabled: true, allowReply: true });
  store.ingest({ ...packet(0), ...profile });
  const [a,b,c] = ['1','2','3'].map((chat,index) => {
    const target = { ...profile,chat,peer:'7'+chat,replyTo:'32' };
    const [id] = store.ingest({ ...packet(index+1,{ ...post,target,actor:'tg-' + target.peer }), ...profile });
    store.analyzed(store.get(id!),{ group:'draft',draft:'Только по запросу',urgent:false,reason:'Вопрос' });
    return store.get(id!);
  });
  const approve = (item: CommDetail, now: number) => store.decide({ ...ref(item),decision:'approve' },allowed,now,policy);
  const claim = (item: CommDetail, now: number) => store.outbox.claim(item.operation!,allowed,now,policy);
  expect(() => store.outbox.claim(randomUUID(),allowed,1000,policy)).toThrow();
  expect(() => store.decide({ ...ref(a!),decision:'approve' },allowed,1000)).toThrow();
  const late = approve(c!,1000);
  const first = approve(a!,1000);
  expect(claim(first,1000)).toMatchObject({ action:'deliver',job:{ target:a!.target,digest:a!.digest } });
  expect(claim(first,1000)?.action).toBe('lookup');
  expect(() => approve(a!,1000)).toThrow();
  const denied = store.outbox.settle(first.operation!,'failed',1000);
  expect(() => approve(denied,1001)).toThrow('Retry later');
  const second = approve(b!,1001);
  expect(claim(second,1001)?.action).toBe('deliver');
  expect(store.outbox.wait(c!.target,policy,1002)).toBe(1100);
  expect(store.outbox.wait(a!.target,policy,1002)).toBe(1300);
  expect(claim(late,1002)).toBeUndefined();
  const third = store.get(c!.id);
  expect(third.status).toBe('review');
  const saved = store.decide({ ...ref(third),decision:'edit',text:'Ответ' },allowed,1002);
  expect(() => approve(saved,1099)).toThrow('Retry later');
  expect(store.outbox.wait(c!.target,policy,1100)).toBe(0);
  expect(store.outbox.settle(second.operation!,{ retryAt:1600 },1100,'deliver').status).toBe('failed');
  store.configure({ ...store.access(profile), enabled:false,allowReply:false });
  store = await start();
  store.configure({ ...store.access(profile), enabled:true,allowReply:true });
  expect(store.outbox.wait(a!.target,policy,1599)).toBe(1600);
  expect(db.comms(other).outbox.wait(a!.target,policy,1599)).toBe(0);
  const retry = store.get(saved.id);
  expect(() => approve(retry,1599)).toThrow('Retry later');
  expect(store.outbox.wait(c!.target,policy,1600)).toBe(0);
  expect(store.outbox.pending()).toEqual([]);
  expect(store.get(saved.id)).toEqual(retry);
  const approved = approve(retry,1600);
  expect(claim(approved,1600)?.action).toBe('deliver');
  expect(claim(approved,1601)?.action).toBe('lookup');
  const lost = store.outbox.settle(approved.operation!,{ retryAt:2000 },1601,'lookup');
  expect(lost.status).toBe('unknown');
  expect(store.outbox.wait(a!.target,policy,1900)).toBe(2000);
  expect(() => approve(lost,2001)).toThrow();
  expect(claim(lost,2100)?.action).toBe('lookup');
});

it('voids a pending reply after a source revocation even if the source later becomes available', async () => {
  const { store,initial } = await prepared();
  const queued = store.decide({ ...ref(initial),decision:'approve' },allowed);
  expect(store.outbox.claim(queued.operation!,allowed,1000,undefined,()=>false)).toBeUndefined();
  expect(store.get(initial.id)).toMatchObject({ status:'review',draft:initial.draft });
  expect(store.outbox.pending()).toEqual([]);
  expect(() => store.outbox.claim(queued.operation!,allowed)).toThrow();
});

it('wakes a draft once after restart, with stale decisions and revoked reminders blocked', async () => {
  const { store, initial } = await prepared();
  const later = store.decide({ ...ref(initial),decision:'later',until:5000 },allowed,3000);
  expect(later.status).toBe('later');
  expect(() => store.decide({ ...ref(later),decision:'approve' },allowed,4100)).toThrow();
  expect(() => store.decide({ ...ref(initial),decision:'approve' },allowed,4200)).toThrow();
  expect(store.wake(allowed,4000)).toEqual({next:5000,due:[]});
  expect(db.comms(other).wake(allowed,5000).due).toEqual([]);
  const reopened = await start();
  expect(reopened.wake(()=>false,6000).due).toEqual([]);
  expect(reopened.wake(allowed,6100).due).toEqual([initial.id]);
  expect(reopened.wake(allowed,6200).due).toEqual([]);
  const draft = reopened.get(initial.id);
  expect(draft).toMatchObject({status:'draft',draft:initial.draft});
  const again = reopened.decide({...ref(draft),decision:'later',until:7000},allowed,6300);
  reopened.decide({...ref(again),decision:'resume'},allowed,6400);
  expect(reopened.wake(allowed,7400).due).toEqual([]);
  expect(reopened.outbox.pending()).toEqual([]);
});

it('cancels a deferred draft on a newer question without losing the human response', async () => {
  const { store,initial } = await prepared();
  store.decide({ ...ref(initial),decision:'later',until:5000 },allowed,3000);
  store.ingest(packet(2,{...post,externalId:'33',at:4000,text:'Обновили условия'}));
  expect(store.get(initial.id)).toMatchObject({status:'review',draft:initial.draft});
  expect(store.wake(allowed,6000).due).toEqual([]);
});

it('can cancel and schedule a follow-up, keeping one receipt and no reusable approval', async () => {
  const { store,initial } = await prepared();
  const {operation} = store.decide({...ref(initial),decision:'approve'},allowed,2000);
  store.outbox.claim(operation!,allowed);
  const sent = store.outbox.settle(operation!,{operation:operation!,digest:initial.digest,target:post.target,message:'ok',at:3000});
  const reminder = store.decide({...ref(sent),decision:'later',until:5000},allowed,3100);
  const canceled = store.decide({...ref(reminder),decision:'resume'},allowed,3200);
  expect(canceled.receipt).toEqual(sent.receipt);
  expect(store.wake(allowed,6000).due).toEqual([]);
  store.decide({...ref(canceled),decision:'later',until:9000},allowed,6100);
  const reopened = await start();
  expect(reopened.wake(allowed,9100).due).toEqual([initial.id]);
  const current = reopened.get(initial.id);
  expect(current.status).toBe('manual');
  expect(current.draft).toBeUndefined();
  expect(current.posts.filter(p => p.self)).toHaveLength(1);
  for (const item of [initial,reminder,canceled,current])
    expect(()=>reopened.decide({...ref(item),decision:'approve'},allowed)).toThrow();
  expect(reopened.outbox.pending()).toEqual([]);
  const sql = file();
  try { expect(sql.prepare('SELECT state FROM comm_outbox').pluck().all()).toEqual(['confirmed']); }
  finally { sql.close(); }
});

it('retains a legacy random thread ID and skips only the baseline after resetting the runtime',async()=>{
  const store=await start();
  store.configure({...store.access(key),enabled:true,allowReply:true});
  const id=randomUUID();
  const original=file();
  const identity=createHash('sha256').update(JSON.stringify(commThreadKey(post.target))).digest('hex');
  try {
    original.prepare(`INSERT INTO threads(id,source,created_at,updated_at,owner,mode,connection,comm_key)
      VALUES(?,'mattermost',1000,1000,?,'replay','work',?)`).run(id,owner,identity);
  } finally {original.close();}
  expect(store.ingest(packet(0,post))).toEqual([id]);
  const watch=db.watches.create(owner,{...messageWatch('mattermost',id),id:randomUUID(),revision:1,creator:'user',status:'waiting',
    createdAt:new Date(1000).toISOString(),expiresAt:new Date(5000).toISOString()},100,1000,false);
  db.close();
  rmSync(join(home,'state'),{recursive:true}); mkdirSync(join(home,'state'));
  db=await openStorage(home,{migrationsFolder:migrations,mode:'replay'});
  db.watches.restore(2000,()=>false);
  const recovered=db.comms(owner);
  expect(recovered.ingest(packet(0,post))).toEqual([id]);
  recovered.ingest(packet(1,{...post,externalId:'33',at:2500}));
  const next=recovered.events.notices()[0]!;
  expect(db.watches.observeMessage(owner,next,3000,()=> 'match')).toHaveLength(1);
  expect(db.watches.observeMessage(owner,next,3000,()=> 'match')).toEqual([]);
  expect(db.watches.hits(owner)[0]).toMatchObject({watchId:watch.id,eventId:next});
});

it('counts a delivery only from its matching receipt and keeps the decision history scoped after recalculation',async()=>{
  const {store,initial}=await prepared();
  const marker='Проверю конфиденциальное сообщение в понедельник.';
  const edited=store.decide({...ref(initial),decision:'edit',text:marker},allowed);
  const queued=store.decide({...ref(edited),decision:'approve'},allowed);
  const operation=queued.operation!;
  store.outbox.claim(operation,()=>true);
  store.outbox.settle(operation,'unknown');
  const scope=audiences('replay',[{owner,...store.access(key)}]);
  const date=new Date().toISOString().slice(0,10);
  const query={from:date,to:date,who:'all',groupBy:'channel'} as const;
  const day={date,who:'all'} as const;
  db.activity.refresh('UTC');
  expect(db.activity.query(query,scope).totals).toMatchObject({draft:1,edit:1,approve:1,sent:0});
  const receipt={operation,digest:edited.digest,target:post.target,message:'confirmed',at:Date.now()};
  store.outbox.settle(operation,receipt);
  for (const full of [false,true,true]) {
    db.activity.refresh('UTC',[],full);
    const data=db.activity.query(query,scope);
    expect(data.groups.find(g=>g.group==='mattermost')?.totals).toMatchObject({draft:1,edit:1,approve:1,sent:1});
    expect(db.activity.day(day,undefined,scope).items.filter(e=>e.kind==='sent')).toMatchObject([{itemId:initial.id}]);
    const history=store.history(initial.id);
    expect(history.entries).toHaveLength(4);
    const edit=history.entries.find(e=>e.kind==='edit')!;
    expect(edit).toMatchObject({actor:'user',digest:initial.digest,version:initial.version});
    expect(store.editProof(initial.id,edit.decision!)).toBe(true);
    expect(store.editProof(initial.id,randomUUID())).toBe(false);
    expect(history.entries.find(e=>e.kind==='sent')).toMatchObject({operation,digest:edited.digest});
    expect(JSON.stringify([history,data,db.activity.unlinked()])).not.toContain(marker);
  }
  for (const grants of [[],audiences('replay',[{owner:other,...store.access(key)}]),audiences('live',[{owner,...store.access(key)}])]) {
    expect(db.activity.query(query,grants).totals.sent).toBe(0);
    expect(db.activity.day(day,undefined,grants).items.some(e=>e.itemId===initial.id)).toBe(false);
  }
  expect(()=>db.comms(other).history(initial.id)).toThrow();
  store.configure({...store.access(key),enabled:false,allowReply:false});
  expect(()=>store.history(initial.id)).toThrow();
});

it('starts a new human decision clock after a reminder without counting the intervening wait twice',async()=>{
  const store=await start();
  const minute=60000;
  const from=Date.parse('2026-12-18T10:00:00Z');
  store.configure({...store.access(key),enabled:true,allowReply:true});
  store.ingest(packet(0),from);
  const [id]=store.ingest(packet(1,post),from);
  store.analyzed(store.get(id!),{group:'draft',urgent:false,reason:'Вопрос',draft:'Когда?'},from);
  const item=store.get(id!);
  const {operation}=store.decide({...ref(item),decision:'approve'},allowed,from+minute);
  store.outbox.claim(operation!,()=>true,from+minute);
  const sent=store.outbox.settle(operation!,{operation:operation!,digest:item.digest,target:post.target,
    message:'reply',at:from+minute},from+minute);
  const reminder=store.followUp(sent,'Напомню о вопросе.',from+30*minute,'system');
  store.decide({...ref(reminder),decision:'reject'},allowed,from+31*minute);
  const scope=audiences('replay',[{owner,...store.access(key)}]);
  db.activity.refresh('UTC');
  const day='2026-12-18';
  expect(db.activity.query({from:day,to:day,who:'all'},scope).totals).toMatchObject({waitMs:2*minute,draft:2,sent:1});
});

it('removes pre-scope message facts while upgrading an existing intermediate profile',async()=>{
  const prior=join(home,'older');
  cpSync(migrations,prior,{recursive:true});
  const path=join(prior,'runtime/meta/_journal.json');
  const journal=JSON.parse(readFileSync(path,'utf8'));
  journal.entries=journal.entries.slice(0,33);
  writeFileSync(path,JSON.stringify(journal));
  await start(prior);
  const old=file(),day='2026-12-18',at=Date.parse(day);
  const stale={kind:'draft',mode:'replay',key:'d'.repeat(64),actor:'agents',at,duration:0,channel:'mail',
    workflowId:'private',runId:randomUUID(),stepId:randomUUID()};
  old.prepare('INSERT INTO activity_events(mode,event_key,ts,day,hour,actor,body,historical) VALUES(?,?,?,?,?,?,?,0)')
    .run(stale.mode,stale.key,at,day,0,stale.actor,JSON.stringify(stale));
  old.close();
  await start();
  db.activity.refresh('UTC',[],true);
  expect(db.activity.query({from:day,to:day,who:'all'}).totals.count).toBe(0);
  expect(db.activity.day({date:day,who:'all'}).items).toEqual([]);
});

it('reconciles a damaged receipt on full rebuild even if the retained log still claims delivery',async()=>{
  const {store,initial}=await prepared();
  const {operation}=store.decide({...ref(initial),decision:'approve'},allowed);
  store.outbox.claim(operation!,()=>true);
  store.outbox.settle(operation!,{operation:operation!,digest:initial.digest,target:post.target,message:'ack',at:Date.now()});
  const scope=audiences('replay',[{owner,...store.access(key)}]);
  const date=new Date().toISOString().slice(0,10);
  const query={from:date,to:date,who:'all'} as const;
  db.activity.refresh('UTC');
  expect(db.activity.query(query,scope).totals.sent).toBe(1);
  const fact=db.activity.unlinked().find(fact=>fact.kind==='sent')!;
  const raw=file();
  try {raw.prepare("UPDATE comm_outbox SET receipt=json_set(receipt,'$.digest',?) WHERE operation=?")
    .run('f'.repeat(64),operation);} finally {raw.close();}
  expect(store.history(initial.id).entries.some(entry=>entry.kind==='sent')).toBe(false);
  db.activity.refresh('UTC',[{fact,seq:1,session:randomUUID()}],true);
  expect(db.activity.query(query,scope).totals.sent).toBe(0);
});

async function resetRuntime() {
  db.close();
  rmSync(join(home,'state'),{recursive:true});
  mkdirSync(join(home,'state'));
  db=await openStorage(home,{migrationsFolder:migrations,mode:'replay'});
  return db.comms(owner);
}

it('rebuilds old pages as inert history through a restart, then routes only a new event',async()=>{
  const {store,initial}=await prepared();
  const end=packet(2,{...post,externalId:'33',at:1500});
  store.ingest(end);
  const old=store.get(initial.id);
  let restored=await resetRuntime();
  const never=():never=>{throw new Error('Unexpected reroute');};
  restored.ingest(packet(0),2000,never);
  restored.ingest(packet(1,post),2001,never);
  expect(restored.lastSync(key)).toBeUndefined();
  expect(()=>restored.synced(key,1)).toThrow('Unverified history');
  restored=await start();
  expect(restored.cursor(key)).toBe(2);
  restored.ingest(end,2002,never);
  restored.synced(key,1,2010);
  expect(restored.lastSync(key)).toBe(2010);
  const current=restored.get(initial.id);
  expect(current).toMatchObject({status:'info',posts:old.posts});
  expect(current.source).not.toBe(old.source);
  expect(restored.list({generation:0},allowed).pending).toBe(0);
  expect(restored.events.notices()).toEqual([]);
  expect(restored.nextAnalysis(allowed)).toBeUndefined();
  expect(restored.outbox.pending()).toEqual([]);
  expect(()=>restored.decide({...ref(initial),decision:'approve'},allowed)).toThrow();
  let calls=0;
  restored.ingest(packet(3,{...post,externalId:'34',at:2100}),2101,()=>{calls++;return [];});
  expect(calls).toBe(1);
  expect(restored.events.notices()).toHaveLength(1);
  expect(restored.nextAnalysis(allowed)?.id).toBe(initial.id);
});

it('does not treat another owner or a damaged checkpoint as authorization to replay work',async()=>{
  const {initial}=await prepared();
  const restored=await resetRuntime();
  const otherStore=db.comms(other);
  otherStore.configure({...otherStore.access(key),enabled:true});
  otherStore.ingest(packet(0));
  otherStore.ingest(packet(1,post));
  expect(otherStore.events.notices()).toHaveLength(1);
  restored.ingest(packet(0));
  restored.ingest(packet(1,{...post,text:'Другая страница'}));
  expect(restored.get(initial.id).status).toBe('info');
  expect(restored.events.notices()).toEqual([]);
  expect(()=>restored.synced(key,1)).toThrow('Unverified history');
});

it('initializes a missing checkpoint from an existing communication cursor at upgrade',async()=>{
  const {initial}=await prepared();
  db.close();
  const old=new Database(join(home,'flow.db'));
  try {
    // Back to the state before 0020: later migrations go too.
    old.exec('DROP TABLE computer_apps');
    old.exec('DROP TABLE local_branches; DROP TABLE local_repositories; DROP TABLE local_folders');
    old.exec('DROP TABLE browser_accounts');
    old.exec('DROP TABLE company_connections');
    old.exec('ALTER TABLE connectors DROP COLUMN comm_seen');
    old.exec('DELETE FROM __drizzle_migrations WHERE rowid IN (SELECT rowid FROM __drizzle_migrations ORDER BY rowid DESC LIMIT 6)');
  } finally {old.close();}
  await start();
  const restored=await resetRuntime();
  restored.ingest(packet(0));
  restored.ingest(packet(1,post));
  expect(restored.get(initial.id).status).toBe('info');
  expect(restored.events.notices()).toEqual([]);
});

it('binds a late receipt to its original operation after revocation and a newer reply',async()=>{
  const {store,initial}=await prepared();
  const op=store.decide({...ref(initial),decision:'approve'},allowed).operation!;
  expect(store.outbox.claim(op,allowed)?.action).toBe('deliver');
  store.configure({...store.access(key),enabled:false,allowReply:false});
  expect(store.outbox.claim(op,allowed)).toBeUndefined();
  const receipt={operation:op,digest:initial.digest,target:post.target,message:'ack',at:2500};
  expect(()=>db.comms(other).outbox.settle(op,receipt)).toThrow();
  store.configure({...store.access(key),enabled:true,allowReply:true});
  store.ingest(packet(2,{...post,at:3000,externalId:'41',text:'Другая просьба'}));
  expect(store.outbox.claim(op,allowed)?.action).toBe('lookup');
  expect(()=>store.outbox.settle(op,{...receipt,operation:randomUUID()})).toThrow();
  const after=store.outbox.settle(op,receipt);
  expect(after).toMatchObject({status:'review',excerpt:'Другая просьба'});
  expect(after.receipt).toBeUndefined();
  expect(()=>store.outbox.settle(op,receipt)).toThrow();
  expect(store.history(initial.id).entries.filter(e=>e.kind==='sent').map(e=>e.operation)).toEqual([op]);
  expect(store.outbox.pending()).toEqual([]);
});

it('repairs a missed migration backfill on the following startup without requiring a pending migration',async()=>{
  const {initial}=await prepared();
  db.close();
  const config=new Database(join(home,'flow.db'));
  try {config.exec('UPDATE connectors SET comm_seen=NULL');} finally {config.close();}
  await start();
  const restored=await resetRuntime();
  restored.ingest(packet(0));
  restored.ingest(packet(1,post));
  expect(restored.get(initial.id).status).toBe('info');
  expect(restored.events.notices()).toEqual([]);
});

it('advances a lagging settings WAL only when both page proofs match in the recorded order',async()=>{
  const store=await start();
  store.configure({...store.access(key),enabled:true,allowReply:true});
  const pages=[packet(0),packet(1,post),packet(2,{...post,externalId:'33',at:1200})];
  store.ingest(pages[0]!);
  const config=new Database(join(home,'flow.db'));
  try {
    const checkpoint=config.prepare('SELECT comm_seen FROM connectors WHERE comm_owner=?').pluck().get(owner);
    store.ingest(pages[1]!);store.ingest(pages[2]!);
    config.prepare('UPDATE connectors SET comm_seen=? WHERE comm_owner=?').run(checkpoint,owner);
  } finally {config.close();}
  const resumed=await start();
  expect(resumed.rebuilding(key)).toBe(true);
  expect(resumed.cursor(key,p=>p===2?packet(2,post):pages[p])).toBe(3);
  expect(resumed.rebuilding(key)).toBe(true);
  expect(()=>resumed.synced(key,1)).toThrow('Unverified history');
  expect(resumed.cursor(key,p=>pages[p])).toBe(3);
  expect(resumed.rebuilding(key)).toBe(false);
  resumed.synced(key,1);
  expect(resumed.events.notices()).toHaveLength(2);
  const restored=await resetRuntime();
  for (const page of pages) restored.ingest(page);
  expect(restored.rebuilding(key)).toBe(false);
  expect(restored.events.notices()).toHaveLength(0);
});

// S6-17.5: a live channel keeps an opaque position together with the posts it brought.
it('stores a live page with its position and reads back its own reply once',async()=>{
  const store=await start();
  expect(store.position(key)).toBeNull();
  expect(()=>store.append(key,{after:null,next:'a',posts:[]})).toThrow('Out of order page');
  store.configure({...store.access(key),enabled:true,allowReply:true});
  expect(store.append(key,{after:null,next:'a',posts:[]})).toEqual({touched:[],skipped:0});
  const {touched:[id]}=store.append(key,{after:'a',next:'b',posts:[post]});
  store.analyzed(store.get(id!),{group:'draft',urgent:false,reason:'Есть вопрос',draft:'Отвечу завтра'});
  const send=()=>{
    const item=store.get(id!);
    const op=store.decide({id:item.id,version:item.version,digest:item.digest,decision:'approve'},()=>true).operation!;
    const {job}=store.outbox.claim(op,()=>true)!;
    return {op,receipt:{operation:op,digest:job.digest,target:job.target,message:'77',at:5000}};
  };
  const {op,receipt}=send();
  const mine:CommPost={...post,externalId:'77',at:5000,author:'Анна',actor:'anna',text:'Отвечу завтра',self:true};
  // The channel may read the sent reply before its confirmation arrives, and again after it.
  expect(store.append(key,{after:'b',next:'c',posts:[mine]}).skipped).toBe(0);
  expect(store.outbox.settle(op,receipt).status).toBe('sent');
  expect(store.append(key,{after:'c',next:'d',posts:[mine]}).skipped).toBe(0);
  expect(store.get(id!).posts.filter(p=>p.self)).toMatchObject([{externalId:'77',operation:op}]);
  expect(store.get(id!).status).toBe('sent');
});

it('stops asking after the person answered in the messenger, but not for an older message of theirs',async()=>{
  const store=await start();
  store.configure({...store.access(key),enabled:true,allowReply:true});
  const {touched:[id]}=store.append(key,{after:null,next:'a',posts:[post]});
  store.analyzed(store.get(id!),{group:'draft',urgent:false,reason:'Есть вопрос',draft:'Отвечу'});
  const own=(externalId:string,at:number):CommPost=>({...post,externalId,at,author:'Анна',actor:'anna',text:'Уже ответила',self:true});
  expect(store.append(key,{after:'a',next:'b',posts:[own('70',post.at-1)]}).touched).toEqual([]);
  expect(store.get(id!).status).toBe('draft');
  expect(store.append(key,{after:'b',next:'c',posts:[own('78',post.at+1)]}).touched).toEqual([id]);
  expect(store.get(id!)).toMatchObject({status:'info',analysis:{group:'info'}});
  expect(store.get(id!).draft).toBeUndefined();
});

it('forgets a live channel of another account but keeps what was sent',async()=>{
  const store=await start();
  store.configure({...store.access(key),enabled:true,allowReply:true});
  const {touched:[id]}=store.append(key,{after:null,next:'a',posts:[post]});
  store.analyzed(store.get(id!),{group:'draft',urgent:false,reason:'Есть вопрос',draft:'Отвечу'});
  const item=store.get(id!);
  const op=store.decide({id:item.id,version:item.version,digest:item.digest,decision:'approve'},()=>true).operation!;
  store.forget(key);
  expect(store.position(key)).toBeNull();
  expect(store.get(id!)).toMatchObject({status:'info'});
  expect(store.outbox.pending()).toEqual([]);
  expect(()=>store.outbox.claim(op,()=>true)).toThrow('Missing proof');
});
