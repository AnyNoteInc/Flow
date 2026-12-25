import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
let home: string, db: Storage;
const open = () => openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-browser-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const review = (kind: 'site' | 'submit') => ({
  id: randomUUID(), version: 1 as const, createdAt: '2026-12-25T10:00:00.000Z', expiresAt: '2026-12-25T10:15:00.000Z',
  session: randomUUID(), threadId: randomUUID(), tabId: randomUUID(), site: 'http://127.0.0.1:4100', url: 'http://127.0.0.1:4100/form',
  request: kind === 'site' ? { kind } : { kind, form: { action: 'http://127.0.0.1:4100/send', method: 'post' as const, control: 'Отправить',
    fields: [{ name: 'user', label: 'Имя', value: 'Анна', secret: false }, { name: 'password', label: 'Пароль', value: '', secret: true }] } },
});

it('keeps site rules and service accounts, and names only the secret', () => {
  const store = db.browser;
  expect(store.site('example.com')).toBeUndefined();
  store.setSite('example.com', 'allow');
  store.setSite('http://127.0.0.1:4100', 'deny');
  expect(store.sites()).toEqual([{ site: 'example.com', policy: 'allow' }, { site: 'http://127.0.0.1:4100', policy: 'deny' }]);
  store.setSite('example.com', null);
  expect(store.site('example.com')).toBeUndefined();
  expect(() => store.setSite('http://example.com', 'allow')).toThrow();
  store.setAccount('example.com', { username: 'robot', secret: 'site.example' });
  expect(store.account('example.com')).toEqual({ site: 'example.com', username: 'robot', secret: 'site.example' });
  expect(() => store.setAccount('example.com', { username: 'robot', secret: '${secret:x}' })).toThrow();
  store.setAccount('example.com', null);
  expect(store.accounts()).toEqual([]);
});

it('spends a card once, only for its owner, and expires what a restart leaves', async () => {
  const store = db.browser;
  const card = store.create(owner, review('submit'));
  expect(card.browserRequest.request.kind).toBe('submit');
  expect(store.decide(other, card, 'approve')).toBe(false);
  expect(() => store.decide(owner, { ...card, digest: '0'.repeat(64) }, 'approve')).toThrow('Mismatched review');
  expect(store.decide(owner, card, 'approve')).toBe(true);
  expect(store.decide(owner, card, 'reject')).toBe(false);
  store.create(owner, review('site'));
  expect(store.recover()).toBe(1);
  db.close();
  db = await open();
  expect(db.browser.recover()).toBe(0);
});
