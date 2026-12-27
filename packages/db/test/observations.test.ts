import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ObservationDefinition, WatchDefinition } from '@flow/shared';
import { openStorage, type Storage } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');
const owner = 'a'.repeat(64), other = 'b'.repeat(64), at = Date.parse('2026-12-26T10:00:00Z');
let home: string, store: Storage | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-db-observe-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
});
afterEach(() => { store?.close(); store = undefined; rmSync(home, { recursive: true, force: true }); });
async function open(mode: 'live' | 'replay' = 'live', folder = migrationsFolder) {
  store?.close();
  store = undefined;
  return store = await openStorage(home, { mode, migrationsFolder: folder });
}
function raw(file: string, work: (db: Database.Database) => void) {
  store?.close();
  store = undefined;
  const db = new Database(join(home, file));
  try { work(db); } finally { db.close(); }
}
const definition = (patch: Partial<ObservationDefinition> = {}): ObservationDefinition => ({
  version: 2, id: randomUUID(), revision: 1, title: 'Страница', subject: { kind: 'page', url: 'https://example.com/', login: false },
  rule: { kind: 'changed' }, everyMinutes: 15, repeat: false, action: { kind: 'notify' }, creator: 'user', status: 'waiting',
  createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 86_400_000).toISOString(), ...patch,
});
const reading = (text: string) => ({ title: 'Страница', text, facts: {} });
const judged = (outcome: 'base' | 'changed' | 'match' | 'ask', fingerprint: string = outcome) => ({ outcome, fingerprint, holds: null, summary: 'Изменилось' });

// Every kind an earlier version could write, as it wrote it.
const events: Array<[source: WatchDefinition['source'], target: string, condition: WatchDefinition['condition']]> = [
  ['jira', 'PAY-241', { event: 'issue.status', value: 'Done' }], ['jira', 'PAY-242', { event: 'issue.assignee', value: 'ivan' }],
  ['jira', 'PAY-243', { event: 'issue.field', field: 'priority', value: 'High' }], ['jira', 'PAY-244', { event: 'issue.comment', meaning: 'Ответили' }],
  ['jira', 'billing-open', { event: 'jql.added' }], ['gitlab', 'mr-17', { event: 'mr.review', value: 'approved' }], ['gitlab', 'mr-18', { event: 'mr.comment' }],
  ['gitlab', 'branch-main', { event: 'pipeline.status', value: 'failed' }], ['sentry', '241', { event: 'issue.regression' }], ['sentry', '242', { event: 'issue.frequency' }],
  ['mattermost', randomUUID(), { event: 'mattermost.reply' }], ['mattermost', randomUUID(), { event: 'mattermost.mention' }],
  ['mail', randomUUID(), { event: 'mail.reply' }], ['telegram', randomUUID(), { event: 'telegram.reply' }],
];
function oldRows(db: Database.Database, mode: string) {
  const insert = db.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)');
  for (const [source, target, condition] of events) {
    const id = randomUUID();
    insert.run(id, owner, mode, source, target, at + 86_400_000, JSON.stringify({
      source, target, project: ['mattermost', 'mail', 'telegram'].includes(source) ? 'messages' : 'billing', condition, repeat: true, action: { kind: 'notify' },
      onExpiry: 'notify', id, revision: 1, creator: 'user', createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 86_400_000).toISOString(), status: 'waiting',
    }));
  }
  const damaged = randomUUID();
  insert.run(damaged, other, mode, 'jira', 'OLD-1', at, JSON.stringify({ id: damaged, source: 'jira', status: 'waiting', former: true }));
  db.prepare('INSERT INTO watches(id,source,target,expires_at) VALUES(?,?,?,?)').run(randomUUID(), 'jira', 'FIRST-1', at);
}
/** The migrations as they were before observations of anything. */
function former() {
  const folder = join(home, 'former');
  cpSync(migrationsFolder, folder, { recursive: true });
  const file = join(folder, 'runtime/meta/_journal.json');
  const journal = JSON.parse(readFileSync(file, 'utf8')) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter(entry => entry.tag < '0040');
  writeFileSync(file, JSON.stringify(journal));
  return folder;
}

it('opens a profile with observations of every former kind and closes them once with one card', async () => {
  await open('live', former());
  raw('flow.db', db => { oldRows(db, 'live'); });
  const db = await open();
  // Reading comes before anything is closed: nothing of it may throw.
  expect(db.watches.list(owner)).toHaveLength(events.length);
  expect(db.watches.active()).toHaveLength(events.length);
  expect(db.watches.list(other)).toEqual([]);
  expect(db.observations.list(owner)).toEqual([]);
  const hits = db.observations.retire(at);
  expect(hits.map(({ owner: person, hit }) => [person, hit.kind, hit.title])).toEqual([[owner, 'removed', 'Старые наблюдения закрыты'], [other, 'removed', 'Старые наблюдения закрыты']]);
  expect(hits[0]!.hit.shown).toContain('Jira · PAY-241, Jira · PAY-242');
  expect(db.observations.retire(at)).toEqual([]);
  expect(db.watches.list(owner).every(item => item.status === 'cancelled' && item.revision === 2)).toBe(true);
  expect(db.watches.active()).toEqual([]);
  expect(db.notices.list(owner)).toMatchObject([{ status: 'pending', hit: { kind: 'removed' } }]);
  expect(db.observations.pending(owner)).toBe(1);
  const again = await open();
  again.watches.restore(at, () => true);
  again.observations.restore(at);
  expect(again.notices.list(owner)).toHaveLength(1);
});

it('shows the card about closed observations also to a person who followed only conversations', async () => {
  await open('live');
  raw('flow.db', db => {
    const id = randomUUID();
    db.prepare('INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,?,?,?,?,?)').run(id, owner, 'live', 'mail', randomUUID(), at + 1, JSON.stringify({ id, status: 'waiting', creator: 'user' }));
  });
  const db = await open();
  expect(db.observations.retire(at)).toHaveLength(1);
  // The badge at the icon counts it, so the Inbox has to show it. It quotes nothing of the conversation.
  expect(db.observations.pending(owner)).toBe(1);
  expect(db.notices.list(owner)).toMatchObject([{ status: 'pending', hit: { kind: 'removed', shown: 'Переписка' } }]);
});

it('keeps the training observations and tells both kinds apart', async () => {
  await open('replay');
  raw('flow.db', db => { oldRows(db, 'replay'); });
  const db = await open('replay');
  const item = db.observations.create(owner, definition(), {}, 100, at)!;
  expect(db.observations.list(owner).map(row => row.id)).toEqual([item.id]);
  expect(db.watches.list(owner)).toHaveLength(events.length);
  expect(() => db.watches.get(owner, item.id)).toThrow();
  expect(db.observations.has(owner, item.id)).toBe(true);
  expect(db.observations.has(owner, db.watches.list(owner)[0]!.id)).toBe(false);
  // One limit for both.
  expect(db.observations.create(owner, definition(), {}, events.length + 1, at)).toBeUndefined();
});

it('never shows the path of a file and keeps it for the reader', async () => {
  const db = await open();
  const item = db.observations.create(owner, definition({ subject: { kind: 'path', pick: randomUUID(), shown: 'отчёт.txt', type: 'file' }, everyMinutes: 5 }),
    { path: '/private/tmp/person/отчёт.txt' }, 5, at)!;
  expect(JSON.stringify([db.observations.list(owner), db.observations.get(owner, item.id)])).not.toContain('/private/tmp');
  expect(db.observations.one(owner, item.id).place).toEqual({ path: '/private/tmp/person/отчёт.txt' });
  expect(db.observations.due(owner, at)[0]!.place.path).toContain('/private/tmp');
});

it('starts again after a crash: runs are gone, a written card wins, lost state is read anew', async () => {
  let db = await open();
  const made = (patch?: Partial<ObservationDefinition>) => db.observations.create(owner, definition(patch), {}, 100, at)!;
  const told = made(), run = made({ creator: 'process', runId: randomUUID() }), future = made(), lost = made();
  db.observations.record(owner, told, reading('a'), judged('base'), at + 1, at);
  expect(db.observations.record(owner, told, reading('b'), judged('match'), at + 2, at)).toBeDefined();
  raw('flow.db', flow => {
    flow.prepare("UPDATE watches SET definition=json_set(definition,'$.status','waiting','$.revision',1) WHERE id=?").run(told.id);
    flow.prepare("UPDATE watches SET definition=json_set(definition,'$.subject.kind','future') WHERE id=?").run(future.id);
  });
  raw('state/runtime.db', runtime => { runtime.prepare('DELETE FROM watch_state').run(); });
  db = await open();
  db.observations.restore(at + 5);
  expect(db.observations.get(owner, told.id)).toMatchObject({ status: 'triggered', revision: 2 });
  expect(db.observations.get(owner, run.id).status).toBe('cancelled');
  expect(db.observations.list(owner).map(item => item.id)).not.toContain(future.id);
  expect(db.observations.due(owner, at + 5).map(work => work.item.id)).toEqual([lost.id]);
  expect(db.notices.list(owner)).toHaveLength(1);
});

it('starts a process from the card once, by the hit of the reading', async () => {
  const db = await open();
  const action = { kind: 'run' as const, id: 'summary', version: { revision: 1, digest: 'c'.repeat(64) } };
  const item = db.observations.create(owner, definition({ action, repeat: true }), {}, 5, at)!;
  db.observations.record(owner, item, reading('a'), judged('base'), at + 1, at);
  db.observations.record(owner, item, reading('b'), judged('match'), at + 2, at);
  // While the card waits, the next change is only a reading.
  expect(db.observations.record(owner, item, reading('c'), judged('match', 'c'), at + 3, at)).toBeUndefined();
  const [card] = db.notices.list(owner);
  expect(card).toMatchObject({ launch: { runId: expect.any(String) }, hit: { action } });
  const ref = { id: card!.id, version: card!.version, digest: card!.digest };
  expect(db.notices.decide(owner, { ...ref, decision: 'approve' }, true).status).toBe('applying');
  expect(() => db.notices.decide(owner, { ...ref, decision: 'approve' }, true)).toThrow();
  expect(db.notices.finish(owner, card!.id, true).status).toBe('approved');
  expect(() => db.notices.list(other)).not.toThrow();
  expect(db.notices.list(other)).toEqual([]);
});

it('ends what nobody can read any more and goes on with the rest', async () => {
  let db = await open();
  const made = (patch?: Partial<ObservationDefinition>) => db.observations.create(owner, definition(patch), {}, 100, at)!;
  const [strange, damaged, late, good] = [made(), made(), made(), made({ expiresAt: new Date(at + 10 * 86_400_000).toISOString() })];
  raw('flow.db', flow => {
    flow.prepare("UPDATE watches SET definition=json_set(definition,'$.subject.kind','future') WHERE id IN (?,?)").run(strange.id, damaged.id);
    flow.prepare('UPDATE watches SET expires_at=? WHERE id=?').run(at + 10 * 86_400_000, damaged.id);
  });
  db = await open();
  expect(db.observations.expire(at + 86_400_000).map(({ hit }) => hit.watchId)).toEqual([late.id]);
  // Neither of the two is the next thing to do any more.
  expect(db.observations.due(owner, at + 86_400_000).map(work => work.item.id)).toEqual([good.id]);
  db.observations.postpone(good.id, at + 2 * 86_400_000);
  expect(db.observations.next(owner)).toBe(at + 2 * 86_400_000);
});

it('restores and ends the others when one of them cannot be written', async () => {
  let db = await open();
  const made = (patch?: Partial<ObservationDefinition>) => db.observations.create(owner, definition(patch), {}, 100, at)!;
  const run = () => made({ creator: 'process', runId: randomUUID() });
  const [stuck, other] = [run(), run()], [late, last] = [made(), made()];
  raw('flow.db', flow => { flow.exec(`CREATE TRIGGER stuck BEFORE UPDATE ON watches WHEN old.id IN ('${stuck.id}','${late.id}') BEGIN SELECT RAISE(ABORT,'stuck'); END`); });
  db = await open();
  db.observations.restore(at + 5);
  expect(db.observations.get(owner, stuck.id).status).toBe('waiting');
  expect(db.observations.get(owner, other.id).status).toBe('cancelled');
  expect(db.observations.expire(at + 86_400_000).map(({ hit }) => hit.watchId)).toEqual([last.id]);
});
