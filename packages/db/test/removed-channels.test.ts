import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

// S8-03: a profile of an older «Поток» keeps the rows of its conversations and connections. It opens, and nothing of them is shown or started again.
const migrationsFolder = join(import.meta.dirname, '../migrations');
const owner = 'a'.repeat(64);
const now = Date.now();
let home: string;
let db: Storage;

const open = async () => { db = await openStorage(home, { mode: 'live', migrationsFolder }); };
function old(sql: string, ...values: unknown[]) {
  const file = new Database(join(home, 'flow.db'), { fileMustExist: true });
  try {
    file.prepare('ATTACH DATABASE ? AS runtime').run(join(home, 'state', 'runtime.db'));
    file.prepare(sql).run(...values);
  } finally { file.close(); }
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-removed-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name));
  await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function run(source: 'mail' | 'manual') {
  const { id } = db.runs.enqueue('question', { source, key: source, project: source === 'mail' ? 'messages' : 'demo',
    title: 'Письмо о сроке', time: new Date(now).toISOString() }, 0, { revision: 1, digest: 'd'.repeat(64) }).run;
  db.runs.claim(2, ['question']);
  return id;
}

it('leaves the runs of a conversation out of the list, the totals and the activity, also after a full rebuild', () => {
  const [hidden, shown] = [run('mail'), run('manual')];
  for (const id of [hidden, shown]) db.runs.finish(id, 'completed');
  expect([hidden, shown].map(id => db.runs.visible(id))).toEqual([false, true]);
  expect(db.runs.list().map(item => item.id)).toEqual([shown]);
  expect(db.runs.recent({ workflowId: 'question' }).map(item => item.id)).toEqual([shown]);
  expect(db.runs.overview()).toMatchObject({ totals: { completed: 1 } });
  const date = new Date(now).toISOString().slice(0, 10);
  const year = { from: date, to: date, who: 'all' as const };
  const fact = { key: 'b'.repeat(64), audience: 'c'.repeat(64), at: now, mode: 'live', actor: 'agents', kind: 'sent', duration: 0, channel: 'mail', itemId: randomUUID() };
  old(`INSERT INTO runtime.activity_events(mode,event_key,ts,day,hour,actor,body,historical) VALUES('live',?,?,?,1,'agents',?,0)`,
    fact.key, now, date, JSON.stringify(fact));
  for (const all of [false, true]) {
    db.activity.refresh('UTC', [], all);
    expect(db.activity.query(year).totals).toMatchObject({ count: 2, completed: 1 });
    expect(db.activity.day({ date, who: 'all' }).items.map(item => item.kind).sort()).toEqual(['completed', 'manual']);
    expect(db.activity.unlinked().some(item => item.runId === hidden || item.key === fact.key)).toBe(false);
  }
});

it('stops an observation of a conversation at start and keeps it readable, without its notices', async () => {
  const watch = (source: string, project: string, target: string, event: string) => {
    const item = { id: randomUUID(), revision: 1, status: 'waiting', creator: 'user', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(),
      source, project, target, condition: { event }, action: { kind: 'notify' }, onExpiry: 'notify', repeat: false };
    old(`INSERT INTO watches(id,owner,mode,source,target,expires_at,definition) VALUES(?,?,'live',?,?,?,?)`,
      item.id, owner, source, target, now + 86_400_000, JSON.stringify(item));
    return item.id;
  };
  const conversation = watch('mail', 'messages', randomUUID(), 'mail.reply');
  const issue = watch('jira', 'pay', 'PAY-1', 'issue.comment');
  db.close();
  await open();
  db.watches.restore(now, () => true);
  expect(db.watches.get(owner, conversation)).toMatchObject({ status: 'cancelled', revision: 2 });
  expect(db.watches.get(owner, issue)).toMatchObject({ status: 'waiting', revision: 1 });
  db.watches.restore(now, () => true);
  expect(db.watches.get(owner, conversation).revision).toBe(2);
  expect(db.watches.active().map(({ item }) => item.id)).toEqual([issue]);
  expect(db.watches.hits(owner)).toEqual([]);
});

it('names every connection of an older Flow without reading its document, and forgets each once', () => {
  const epoch = db.access.epoch();
  const kinds = ['elasticsearch', 'exchange', 'gitlab', 'grafana', 'jaeger', 'jira', 'sentry', 'telegram'];
  for (const kind of kinds)
    old('INSERT INTO company_connections(name,kind,document,revision,updated_at) VALUES(?,?,?,1,?)', 'my-' + kind, kind, '{"old":1}', now);
  // A kind nobody knows stays: no name of its secrets is known either.
  old('INSERT INTO company_connections(name,kind,document,revision,updated_at) VALUES(?,?,?,1,?)', 'later', 'later', '{}', now);
  expect(db.retiredConnections.list()).toEqual(kinds.map(kind => ({ name: 'my-' + kind, kind })));
  for (const kind of [...kinds, 'jira']) db.retiredConnections.remove('my-' + kind);
  db.retiredConnections.remove('later');
  expect(db.retiredConnections.list()).toEqual([]);
  const file = new Database(join(home, 'flow.db'), { readonly: true });
  expect(file.prepare('SELECT name FROM company_connections').pluck().all()).toEqual(['later']);
  file.close();
  expect(db.access.epoch()).toBe(epoch);
});
