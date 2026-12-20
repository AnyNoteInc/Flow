import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commPost, type CommDispatch, type TelegramConnection, type TelegramLogin } from '@flow/shared';
import { loadTdlib } from './tdlib-native.js';
import { training, trainingTdlib, type TrainingTdlib } from './tdlib-training.js';
import { databaseKeyName, openTelegram, telegramFolder, type Keychain, type TelegramAccount } from './telegram-account.js';

const apiHash = '0123456789abcdef0123456789abcdef';
const connection: TelegramConnection = { kind: 'telegram', name: 'tg-work', apiId: 123456, apiHash: '${secret:telegram-api-hash}', chats: ['5101', '-1002001'] };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'flow-telegram-'));
  roots.push(root);
  const home = join(root, 'flow');
  mkdirSync(join(home, 'state'), { recursive: true });
  const stored = new Map([['telegram-api-hash', apiHash]]);
  const keychain: Keychain = {
    async read(name) { return stored.get(name); },
    async write(name, value) { stored.set(name, value); },
    async remove(name) { stored.delete(name); },
  };
  return { root, home, stored, keychain, server: trainingTdlib() };
}
type Setup = ReturnType<typeof setup>;
const open = (env: Setup, server: TrainingTdlib = env.server, options: { sendTimeoutMs?: number } = {}) =>
  openTelegram({ connection, home: env.home, keychain: env.keychain, factory: server.factory, version: '0.6.0', now: () => 1_000, ...options });
function step(account: TelegramAccount, wanted: TelegramLogin['step']) {
  return new Promise<TelegramLogin>((resolve, reject) => {
    if (account.login().step === wanted) return resolve(account.login());
    const timer = setTimeout(() => reject(new Error('Stuck at ' + account.login().step)), 2000);
    account.onLogin(login => { if (login.step === wanted) { clearTimeout(timer); resolve(login); } });
  });
}
async function signIn(env: Setup) {
  const account = await open(env);
  await step(account, 'phone');
  await account.submit({ step: 'phone', phone: training.phone });
  await step(account, 'code');
  await account.submit({ step: 'code', code: training.code });
  await step(account, 'password');
  await account.submit({ step: 'password', password: training.password });
  await step(account, 'ready');
  return account;
}
function files(root: string): string[] {
  return readdirSync(root).flatMap(name => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

describe('signing in', () => {
  it('asks for the phone, the code and the password, and says what was wrong', async () => {
    const env = setup();
    const account = await open(env);
    expect(await step(account, 'phone')).toEqual({ step: 'phone' });
    await account.submit({ step: 'phone', phone: '+79990000000' });
    expect(account.login()).toEqual({ step: 'phone', error: 'phone' });
    await account.submit({ step: 'phone', phone: training.phone });
    expect(await step(account, 'code')).toEqual({ step: 'code', via: 'app', length: 5 });
    await account.submit({ step: 'code', code: '11111' });
    expect(account.login()).toEqual({ step: 'code', via: 'app', length: 5, error: 'code' });
    // An answer for another step is ignored rather than sent.
    expect(await account.submit({ step: 'password', password: training.password })).toMatchObject({ step: 'code' });
    await account.submit({ step: 'code', code: training.code });
    expect(await step(account, 'password')).toEqual({ step: 'password', hint: 'как в учебнике' });
    await account.submit({ step: 'password', password: 'не тот' });
    expect(account.login()).toMatchObject({ step: 'password', error: 'password' });
    await account.submit({ step: 'password', password: training.password });
    expect(await step(account, 'ready')).toEqual({ step: 'ready', user: 'Анна Учебная' });
    await account.close();
  });

  it('waits when Telegram limits attempts', async () => {
    const env = setup();
    const account = await open(env);
    await step(account, 'phone');
    await account.submit({ step: 'phone', phone: training.phone });
    await step(account, 'code');
    for (let i = 0; i < 3; i++) await account.submit({ step: 'code', code: '11111' });
    await account.submit({ step: 'code', code: training.code });
    expect(account.login()).toMatchObject({ step: 'code', error: 'flood', retryAt: 31_000 });
    await account.close();
  });

  it('keeps the session only in ~/.flow and the key only in the keychain, and leaves nothing after logging out', async () => {
    const env = setup();
    const account = await signIn(env);
    const folder = telegramFolder(env.home, 'tg-work');
    const key = env.stored.get(databaseKeyName('tg-work'))!;
    expect(Buffer.from(key, 'base64')).toHaveLength(32);
    const [options] = env.server.opened;
    expect(options).toMatchObject({ apiId: 123456, apiHash, databaseEncryptionKey: key, useTestDc: false,
      databaseDirectory: join(folder, 'db'), filesDirectory: join(folder, 'files'),
      tdlibParameters: { use_secret_chats: false, use_file_database: false } });
    // Everything written lies in the connection's folder, and none of it carries the secrets.
    const written = files(env.root);
    expect(written.length).toBeGreaterThan(0);
    for (const path of written) {
      expect(relative(folder, path).startsWith('..'), path).toBe(false);
      const body = readFileSync(path, 'utf8');
      for (const secret of [training.phone, training.password, training.code, key, apiHash]) expect(body).not.toContain(secret);
    }
    expect(statSync(folder).mode & 0o077).toBe(0);

    // A restart opens the same session without asking again.
    await account.close();
    const again = await open(env);
    await step(again, 'ready');

    await expect(again.logOut()).resolves.toEqual({ remote: true });
    expect(files(env.root)).toEqual([]);
    expect(env.stored.has(databaseKeyName('tg-work'))).toBe(false);
    expect(env.stored.get('telegram-api-hash')).toBe(apiHash);
    const fresh = await open(env);
    await step(fresh, 'phone');
    expect(env.stored.get(databaseKeyName('tg-work'))).not.toBe(key);
    await fresh.close();
  });

  it('starts a new session when the database key is gone from the keychain', async () => {
    const env = setup();
    await (await signIn(env)).close();
    env.stored.delete(databaseKeyName('tg-work'));
    const account = await open(env);
    await step(account, 'phone');
    await account.close();
  });
});

describe('chats and messages', () => {
  it('offers people and groups, not channels, bots, secret chats or Saved Messages', async () => {
    const env = setup();
    const account = await signIn(env);
    expect(await account.chats()).toEqual([
      { id: '5101', title: 'Мария', kind: 'private' },
      { id: '-1002001', title: 'Релиз 2.4', kind: 'group' },
    ]);
    await account.close();
  });

  it('reads the chosen chats from where it stopped, with edits and deletions', async () => {
    const env = setup();
    const account = await signIn(env);
    env.server.write(5101, 5101, 'Старое сообщение до подключения');
    const first = await account.read(null);
    expect(first.baseline).toBe(true);
    expect(first.posts).toEqual([]);
    const changes: unknown[] = [];
    account.onChange(change => changes.push(change));

    const question = env.server.write(5101, 5101, 'Когда выйдет релиз 2.4?');
    env.server.write(-1002001, 5102, 'Сборка зелёная, можно выкладывать.');
    env.server.write(-1002002, 5102, 'Новости канала не читаются.');
    env.server.write(5101, 5101, { _: 'messagePhoto', caption: { _: 'formattedText', text: '', entities: [] } });
    await tick();
    expect(changes).toEqual([{ chat: '5101' }, { chat: '-1002001' }, { chat: '5101' }]);
    const page = await account.read(first.next);
    expect(page.baseline).toBe(false);
    expect(page.posts.map(post => commPost.parse(post))).toEqual(page.posts);
    expect(page.posts.map(post => [post.target.channel === 'telegram' && post.target.chat, post.author, post.kind, post.text])).toEqual([
      ['5101', 'Мария', 'message', 'Когда выйдет релиз 2.4?'],
      ['5101', 'Мария', 'manual', 'Сообщение без текста: фото, файл, стикер или опрос. Откройте его в Telegram.'],
      ['-1002001', 'Денис К.', 'message', 'Сборка зелёная, можно выкладывать.'],
    ]);
    expect(page.posts[2]).toMatchObject({ subject: 'Релиз 2.4', actor: 'tg-5102',
      target: { connection: 'tg-work', chat: '-1002001', peer: '5102' } });
    expect((await account.read(page.next)).posts).toEqual([]);

    changes.length = 0;
    env.server.edit(5101, question.id, 'Когда выйдет релиз 2.5?');
    env.server.remove(5101, question.id);
    await tick();
    expect(changes).toMatchObject([
      { post: { externalId: String(question.id), revision: 2, text: 'Когда выйдет релиз 2.5?' } },
      { post: { externalId: String(question.id), revision: 3, kind: 'deleted' } },
    ]);

    // After a long sleep TDLib pages history in short pages; every message since the cursor is read.
    for (let i = 0; i < 60; i++) env.server.write(-1002001, 5102, `Сообщение ${i + 1}`);
    const caught = await account.read(page.next);
    expect(caught.posts.map(post => post.text)).toEqual(Array.from({ length: 60 }, (_, i) => `Сообщение ${i + 1}`));
    await account.close();
  });
});

describe('sending', () => {
  async function ready(options: { sendTimeoutMs?: number } = {}) {
    const env = setup();
    await (await signIn(env)).close();
    const account = await open(env, env.server, options);
    await step(account, 'ready');
    const question = env.server.write(5101, 5101, 'Когда выйдет релиз?');
    const job: CommDispatch = { operation: '0c8f1a6e-2d3b-4c5d-8e9f-0a1b2c3d4e5f', digest: '7e'.repeat(32),
      target: { channel: 'telegram', connection: 'tg-work', chat: '5101', peer: '5101', replyTo: String(question.id) },
      text: 'Релиз выйдет в пятницу.' };
    return { env, account, job, question };
  }

  it('sends an approved reply once and finds it again after a restart', async () => {
    const { env, account, job, question } = await ready();
    expect(await account.send(job, false)).toBe('unknown');
    expect(env.server.sent(5101)).toHaveLength(0);
    const receipt = await account.send(job, true);
    const [sent] = env.server.sent(5101);
    expect(receipt).toEqual({ operation: job.operation, digest: job.digest, target: job.target, message: String(sent!.id), at: sent!.date * 1000 });
    expect(sent).toMatchObject({ reply_to: { message_id: question.id }, content: { text: { text: job.text } } });
    expect(await account.send(job, true)).toEqual(receipt);
    await account.close();
    const again = await open(env);
    await step(again, 'ready');
    expect(await again.send(job, true)).toEqual(receipt);
    expect(env.server.sent(5101)).toHaveLength(1);
    await again.close();
  });

  it('never sends twice when the result was lost, and finds the first one in the chat', async () => {
    const { env, account, job } = await ready({ sendTimeoutMs: 50 });
    env.server.dropNextSend();
    expect(await account.send(job, true)).toBe('unknown');
    const [sent] = env.server.sent(5101);
    expect(await account.send(job, true)).toMatchObject({ message: String(sent!.id) });
    expect(env.server.sent(5101)).toHaveLength(1);
    await account.close();
  });

  it('refuses a reply outside the chosen chats or the connection', async () => {
    const { env, account, job } = await ready();
    for (const input of [
      { ...job, target: { ...job.target, chat: '5199', peer: '5199' } },
      { ...job, target: { ...job.target, connection: 'tg-other' } },
    ]) expect(await account.send(input, true)).toBe('failed');
    expect(env.server.sent(5101)).toHaveLength(0);
    expect(env.server.sent(5199)).toHaveLength(0);
    await account.close();
  });
});

describe('the pinned TDLib', () => {
  it('loads the version from versions.json without opening a client', () => {
    const { tdlib } = JSON.parse(readFileSync(new URL('../../../versions.json', import.meta.url), 'utf8')) as { tdlib: string };
    expect(tdlib).toBe('1.8.72');
    const require = createRequire(import.meta.url);
    const modules = () => ({ tdl: require('tdl'), tdjson: (require('prebuilt-tdlib') as { getTdjson(): string }).getTdjson() });
    expect(loadTdlib(tdlib, modules).version).toBe(tdlib);
    expect(() => loadTdlib('1.8.71', modules)).toThrow('TDLib 1.8.72 is not the pinned 1.8.71');
  });
});
