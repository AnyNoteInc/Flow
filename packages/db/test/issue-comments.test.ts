import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
let home: string, db: Storage, run: string;
const open = () => openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-comments-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await open();
  run = db.runs.enqueue('engine-check', { source: 'manual', key: 'k', project: 'pay', title: 'T', time: '2026-12-21T09:00:00Z' }).run.id;
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('sends only the version the person approved and keeps the comment to its owner', () => {
  const store = db.issueComments;
  const card = store.propose(owner, run, 'process', 'PAY-12', 'Первый текст');
  expect(store.propose(owner, run, 'process', 'PAY-12', 'Второй текст').id).toBe(card.id);
  expect(store.list(other)).toEqual([]);
  expect(() => store.approve(other, card)).toThrow('Unknown comment');
  expect(() => store.approve(owner, { ...card, digest: '0'.repeat(64) })).toThrow('Stale comment');
  const edited = store.edit(owner, card, 'PAY-13', 'Исправленный текст');
  expect(edited).toMatchObject({ status: 'pending', version: 2, issue: 'PAY-13', comment: 'Исправленный текст' });
  expect(edited.digest).not.toBe(card.digest);
  expect(() => store.approve(owner, card)).toThrow('Stale comment');
  expect(() => store.finish(owner, card.id, { comment: '7' })).toThrow('Not being sent');
  const sending = store.approve(owner, edited);
  expect(sending.status).toBe('applying');
  expect(() => store.approve(owner, sending)).toThrow('Stale comment');
  expect(() => store.edit(owner, sending, 'PAY-13', 'Поздно')).toThrow('Stale comment');
  const sent = store.finish(owner, card.id, { comment: '7' });
  expect(sent.status).toBe('approved');
  expect(() => store.reject(owner, sent)).toThrow('Stale comment');
});

it('returns a comment the crash left half-sent to the person, who repeats or rejects it', async () => {
  const card = db.issueComments.propose(owner, run, 'user', 'PAY-12', 'Текст');
  db.issueComments.approve(owner, card);
  db.close();
  db = await open();
  db.issueComments.recover();
  const [failed] = db.issueComments.list(owner);
  expect(failed).toMatchObject({ status: 'failed', reason: 'interrupted', digest: card.digest });
  const again = db.issueComments.approve(owner, failed!);
  expect(again.status).toBe('applying');
  expect(db.issueComments.finish(owner, card.id, { reason: 'permissions' })).toMatchObject({ status: 'failed', reason: 'permissions' });
});
