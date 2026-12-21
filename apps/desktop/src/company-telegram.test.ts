import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { channelWorker, databaseKeyName, telegramFolder, training, trainingTdlib, type TrainingTdlib } from '@flow/integrations';
import { createRedactor } from '@flow/logging';
import type { CommAccount, CommDetail, CommList, ServiceConnection, TelegramConnection, TelegramSession } from '@flow/shared';
import { channelProcess, telegramSecrets, type ChannelChild, type ChannelProcess } from './channel-process';
import { companyComms, type CompanyComms } from './company-comms';
import { companyConnections } from './company-connections';
import { memoryVault, SecretError } from './secrets';
import { telegramSessions } from './telegram-sign-in';

// S6-17.5b: Telegram from the sign-in in the settings to an approved reply. The storage, the
// services, the process protocol and the TDLib client are real; TDLib is the training one.
const migrations = join(import.meta.dirname, '..', '..', '..', 'packages', 'db', 'migrations');
const connection: TelegramConnection = { kind: 'telegram', name: 'tg-work', apiId: 123456, apiHash: '${secret:company.tg-work.apiHash}', chats: ['5101', '-1002001'] };
const apiHash = '0123456789abcdef0123456789abcdef';
const link = { channel: 'telegram', connection: 'tg-work' } as const;
const key = databaseKeyName('tg-work');
const owner = 'a'.repeat(64);

let home: string, db: Storage, server: TrainingTdlib, service: CompanyComms, channel: ChannelProcess, names: string[];
let vault: ReturnType<typeof memoryVault>, sessions: ReturnType<typeof telegramSessions>, connections: ReturnType<typeof companyConnections>;
let answer: object, crashing: boolean;

function fork(): ChannelChild {
  let receive: (event: { data: unknown }) => void = () => undefined, alive = true;
  const listeners: Array<(message: unknown) => void> = [], exits: Array<() => void> = [];
  channelWorker({ postMessage: message => { setImmediate(() => { if (alive) for (const listener of listeners) listener(structuredClone(message)); }); },
    on: (_event, listener) => { receive = listener; } },
    { fetch: async () => { throw new Error('No mail'); }, telegram: { home, factory: () => server.factory, version: '0.6.0', waitMs: 500 } });
  return { pid: 1, postMessage(message) { if (crashing) setImmediate(() => { for (const done of exits) done(); }); else if (alive) receive({ data: structuredClone(message) }); },
    on: (_event, listener) => { listeners.push(listener); }, once: (_event, done) => { exits.push(done); },
    kill() { alive = false; for (const done of exits) done(); } };
}
const call = <T>(name: string, input: object = {}) => (service.handlers as Record<string, (value: object) => T>)[name]!({ generation: 1, ...input });
const settings = <T>(name: string, input: unknown) => (sessions.handlers as Record<string, (value: unknown) => Promise<T>>)[name]!(input);
const submit = (input: object) => settings<TelegramSession>('company.telegram.answer', { name: 'tg-work', answer: input });
const account = () => call<CommAccount[]>('comms.accounts').find(item => item.channel === 'telegram')!;
const rows = () => call<CommList>('comms.list').rows;
const open = () => call<CommDetail>('comms.get', { id: rows()[0]!.id });
const configure = (enabled: boolean) => call('comms.configure', { access: { ...link, enabled, allowReply: enabled, revision: account().revision } });
const refresh = () => call<Promise<null>>('comms.refresh', { channel: 'telegram' });
const decide = (item: CommDetail, input: object) => call('inbox.decideMessage', { input: { id: item.id, version: item.version, digest: item.digest, ...input } });
async function signIn() {
  await submit({ step: 'phone', phone: training.phone });
  await submit({ step: 'code', code: training.code });
  expect(await submit({ step: 'password', password: training.password })).toMatchObject({ ok: true, login: { step: 'ready', user: 'Анна Учебная' } });
}
async function asked(text = 'Когда выйдет релиз?') {
  await settings('company.telegram.session', 'tg-work');
  await signIn();
  configure(true);
  await refresh();
  const question = server.write(5101, 5101, text);
  // Nobody presses «Обновить»: TDLib tells about the message.
  await vi.waitFor(() => expect(rows()[0]?.status).toBe('draft'));
  return question;
}
const files = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? files(join(root, entry.name)) : [join(root, entry.name)]);

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-company-telegram-'));
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  db = await openStorage(home, { migrationsFolder: migrations, mode: 'live' });
  server = trainingTdlib();
  crashing = false; names = [];
  answer = { group: 'draft', urgent: false, reason: 'Мария ждёт дату.', draft: 'Релиз выйдет в пятницу.' };
  const redactor = createRedactor();
  vault = memoryVault(name => { names.push(name); return true; }, redactor);
  channel = channelProcess({ fork, secrets: telegramSecrets(vault) });
  service = companyComms({ db, redactor, logs: { log: vi.fn() } as never, auth: { owner: () => owner, sessionId: () => 'session' },
    jobs: { agent: async task => ({ threadId: task.threadId, model: task.model, report: JSON.stringify(answer) }), reserve: () => () => undefined },
    processes: { exchange: channelProcess({ fork }), telegram: channel }, changed: vi.fn(), pollMs: 3_600_000, lookupMs: [5, 5], gatherMs: 5 });
  sessions = telegramSessions({ home, channel, vault, connection: name => db.companyConnections.get(name)?.connection,
    changed: (target, state) => service.sessionChanged(target, state) });
  connections = companyConnections({ store: db.companyConnections, vault, changed: service.connectionChanged,
    leave: target => target.kind === 'telegram' ? sessions.leave(target) : Promise.resolve({ remote: true }) });
  await vault.put('company.tg-work.apiHash', apiHash);
  db.companyConnections.save(connection, null);
});
afterEach(async () => { await service.close(); db.close(); rmSync(home, { recursive: true, force: true }); });

it('asks to sign in, then reads the chosen chats and sends exactly the approved reply once', async () => {
  configure(true);
  await expect(refresh()).rejects.toThrow('signin');
  expect(account()).toMatchObject({ state: 'unavailable', issue: 'source', reason: 'signin', scope: ['Выбрано чатов: 2'] });
  configure(false);
  await asked();
  expect(account()).toMatchObject({ state: 'ready', enabled: true });
  const item = open();
  expect(item).toMatchObject({ channel: 'telegram', author: 'Мария', draft: 'Релиз выйдет в пятницу.' });
  decide(item, { decision: 'approve' });
  await vi.waitFor(() => expect(open().status).toBe('sent'));
  expect(server.sent(5101)).toMatchObject([{ content: { text: { text: 'Релиз выйдет в пятницу.' } } }]);
  // The reply comes back from the chat and changes nothing.
  await refresh();
  expect(open()).toMatchObject({ status: 'sent' });
  expect(open().posts.filter(post => post.self)).toHaveLength(1);
});

it('stops asking when the person answered in Telegram', async () => {
  await asked();
  server.reply(5101, 'В пятницу!');
  await vi.waitFor(() => expect(open()).toMatchObject({ status: 'info', analysis: { reason: 'Вы ответили в самом мессенджере.' } }));
  expect(open().posts.at(-1)).toMatchObject({ self: true, text: 'В пятницу!' });
  server.write(5101, 5101, 'А во сколько?');
  await vi.waitFor(() => expect(open().status).toBe('draft'));
});

it('takes an edit and a deletion of a message into account before the reply leaves', async () => {
  const question = await asked();
  const before = open();
  server.edit(5101, question.id, 'Когда выйдет релиз 2.5?');
  await vi.waitFor(() => expect(open().status).toBe('review'));
  expect(() => decide(before, { decision: 'approve' })).toThrow();
  server.remove(5101, question.id);
  await vi.waitFor(() => expect(open().status).toBe('removed'));
  expect(server.sent(5101)).toEqual([]);
});

it('closes the conversations of a chat the person no longer chose', async () => {
  await asked();
  const item = open();
  const next = { ...connection, chats: ['-1002001'] };
  db.companyConnections.save(next, 1);
  service.connectionChanged(connection, next);
  expect(rows()).toEqual([]);
  expect(() => decide(item, { decision: 'approve' })).toThrow();
  expect(account()).toMatchObject({ enabled: true, scope: ['Выбрано чатов: 1'] });
});

it('takes the access away when another person signed in from the same connection', async () => {
  await asked();
  const stored = db.comms(owner).position(link)!;
  db.comms(owner).append(link, { after: stored, next: stored.replace('"5100"', '"6200"'), posts: [] });
  await expect(refresh()).rejects.toThrow('account');
  expect(account()).toMatchObject({ enabled: false, state: 'off' });
  expect(rows()).toEqual([]);
});

it('leaves Telegram: the session, the key and the conversations are gone, the connection stays', async () => {
  await asked();
  expect(await settings('company.telegram.logOut', 'tg-work')).toEqual({ remote: true });
  expect(existsSync(telegramFolder(home, 'tg-work'))).toBe(false);
  await expect(vault.resolve('${secret:' + key + '}', new Set([key]))).rejects.toThrow('missing');
  expect(account()).toMatchObject({ enabled: false });
  expect(await settings('company.telegram.session', 'tg-work')).toMatchObject({ ok: true, login: { step: 'phone' } });
});

it('ends the session together with the connection, and says when Telegram did not confirm it', async () => {
  await asked();
  const remove = (expected: number) => (connections.handlers as Record<string, (value: object) => Promise<object>>)['company.connections.remove']!({ name: 'tg-work', expected });
  expect(await remove(1)).toEqual({ ok: true });
  expect(existsSync(telegramFolder(home, 'tg-work'))).toBe(false);
  await expect(vault.resolve(connection.apiHash, new Set(['company.tg-work.apiHash']))).rejects.toThrow('missing');
  // The second time the process dies instead of answering.
  await vault.put('company.tg-work.apiHash', apiHash);
  const { revision } = db.companyConnections.save(connection, null);
  await settings('company.telegram.session', 'tg-work');
  await signIn();
  crashing = true;
  expect(await remove(revision)).toEqual({ ok: true, session: 'left' });
  expect(existsSync(telegramFolder(home, 'tg-work'))).toBe(false);
});

it('keeps the phone, the code, the password and the key out of every file', async () => {
  await asked();
  const known = await vault.resolve('${secret:' + key + '}', new Set([key])) as string;
  for (const file of files(home)) {
    const content = readFileSync(file);
    for (const secret of [training.phone, training.password, known, apiHash]) expect(content.includes(secret), file).toBe(false);
  }
});

it('gives the process two secrets of its own connection and no other', async () => {
  const secrets = telegramSecrets(vault), id = '0c8f1a6e-2d3b-4c5d-8e9f-0a1b2c3d4e5f', type = 'channel.secret' as const;
  await vault.put('company.gitlab.token', 'glpat-1');
  expect(await secrets(connection, { type, id, action: 'read', name: 'company.tg-work.apiHash' })).toBe(apiHash);
  expect(await secrets(connection, { type, id, action: 'read', name: key })).toBeUndefined();
  names.length = 0;
  for (const request of [{ action: 'read', name: 'company.gitlab.token' }, { action: 'read', name: databaseKeyName('other') },
    { action: 'write', name: 'company.tg-work.apiHash', value: 'x' }, { action: 'remove', name: 'company.tg-work.apiHash' }] as const)
    await expect(secrets(connection, { type, id, ...request })).rejects.toThrow('Unexpected secret');
  const mail = { kind: 'exchange', name: 'tg-work' } as unknown as Extract<ServiceConnection, { kind: 'exchange' }>;
  await expect(secrets(mail, { type, id, action: 'read', name: key })).rejects.toThrow('Unexpected secret');
  expect(names).toEqual([]);
  // A locked keychain is not «no key»: the old session would be deleted.
  const locked = telegramSecrets({ ...vault, resolve: async () => { throw new SecretError('unavailable'); } });
  await expect(locked(connection, { type, id, action: 'read', name: key })).rejects.toThrow('unavailable');
});

it('deletes only the sessions whose connection is gone', async () => {
  for (const name of ['tg-work', 'tg-old']) mkdirSync(join(telegramFolder(home, name), 'db'), { recursive: true });
  mkdirSync(join(home, 'state', 'telegram', 'notes'));
  await sessions.sweep(['tg-work']);
  expect(readdirSync(join(home, 'state', 'telegram')).sort()).toEqual([telegramFolder(home, 'tg-work').split('/').at(-1), 'notes'].sort());
});
