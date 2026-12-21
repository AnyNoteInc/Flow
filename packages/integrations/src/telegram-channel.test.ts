import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { channelEvent, channelReply, type ChannelEvent, type ChannelReply, type CommDispatch, type TelegramConnection } from '@flow/shared';
import { channelWorker } from './company-channel.js';
import { databaseKeyName, telegramFolder, type TdFactory } from './telegram-account.js';
import { training, trainingTdlib, type TrainingTdlib } from './tdlib-training.js';

// S6-17.5b: Telegram through the protocol of its process. TDLib is the training one.
const connection: TelegramConnection = { kind: 'telegram', name: 'tg-work', apiId: 123456, apiHash: '${secret:company.tg-work.apiHash}', chats: ['5101', '-1002001'] };
const key = databaseKeyName('tg-work');
let home: string, server: TrainingTdlib, stored: Map<string, string>, locked: boolean, events: ChannelEvent[], order: string[], stops: Array<() => void>;

function start(options: { connection?: TelegramConnection; pageLimit?: number; answerTimeoutMs?: number; factory?: () => TdFactory } = {}) {
  let receive: (event: { data: unknown }) => void = () => undefined, alive = true;
  const waiting = new Map<string, (reply: ChannelReply) => void>();
  const send = (data: unknown) => receive({ data: structuredClone(data) });
  channelWorker({ on: (_event, listener) => { receive = listener; }, postMessage(raw) {
    if (!alive) return;
    const event = channelEvent.safeParse(raw);
    if (event.success) {
      events.push(event.data);
      order.push(event.data.type);
      if (event.data.type !== 'channel.secret') return;
      const { id, action, name, value } = event.data;
      if (!locked && action === 'write') stored.set(name, value!);
      if (!locked && action === 'remove') stored.delete(name);
      const found = action === 'read' ? stored.get(name) : undefined;
      send(locked ? { type: 'channel.secret', id, ok: false } : { type: 'channel.secret', id, ok: true, ...(found && { value: found }) });
      return;
    }
    const reply = channelReply.parse(raw);
    order.push(reply.type);
    waiting.get(reply.id)?.(reply);
  } }, { fetch: async () => { throw new Error('No mail here'); }, telegram: { home, factory: options.factory ?? (() => server.factory), version: '0.6.0',
    waitMs: 300, answerTimeoutMs: options.answerTimeoutMs ?? 2000, ...(options.pageLimit && { pageLimit: options.pageLimit }) } });
  send({ type: 'channel.config', connection: options.connection ?? connection });
  stops.push(() => { alive = false; });
  return (body: object) => new Promise<ChannelReply>(resolve => { const id = randomUUID(); waiting.set(id, resolve); send({ ...body, id }); });
}
type Ask = ReturnType<typeof start>;
const login = (ask: Ask, answer?: object) => ask({ type: 'channel.login', ...(answer && { answer }) });
async function signIn(ask: Ask) {
  expect(await login(ask)).toMatchObject({ login: { step: 'phone' } });
  expect(await login(ask, { step: 'phone', phone: training.phone })).toMatchObject({ login: { step: 'code' } });
  expect(await login(ask, { step: 'code', code: training.code })).toMatchObject({ login: { step: 'password' } });
  expect(await login(ask, { step: 'password', password: training.password })).toMatchObject({ login: { step: 'ready', user: 'Анна Учебная' } });
}
async function read(ask: Ask, after: string | null) {
  const reply = await ask({ type: 'channel.read', after });
  if (reply.type !== 'channel.page') throw new Error(JSON.stringify(reply));
  return reply.page;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-telegram-channel-'));
  mkdirSync(join(home, 'state'));
  server = trainingTdlib();
  stored = new Map([['company.tg-work.apiHash', '0123456789abcdef0123456789abcdef']]);
  locked = false; events = []; order = []; stops = [];
});
afterEach(() => { for (const stop of stops) stop(); rmSync(home, { recursive: true, force: true }); });

it('walks the person through the sign-in and answers each step with the next one', async () => {
  const ask = start();
  expect(await ask({ type: 'channel.read', after: null })).toMatchObject({ type: 'channel.failed', reason: 'signin' });
  expect(await ask({ type: 'channel.chats' })).toMatchObject({ reason: 'signin' });
  expect(await login(ask)).toMatchObject({ login: { step: 'phone' } });
  expect(await login(ask, { step: 'phone', phone: '+79990000000' })).toMatchObject({ login: { step: 'phone', error: 'phone' } });
  await login(ask, { step: 'phone', phone: training.phone });
  expect(await login(ask, { step: 'code', code: '11111' })).toMatchObject({ login: { step: 'code', error: 'code' } });
  // The right code right after a wrong one is not answered with the old refusal.
  expect(await login(ask, { step: 'code', code: training.code })).toMatchObject({ login: { step: 'password', hint: training.hint } });
  expect(await login(ask, { step: 'password', password: training.password })).toMatchObject({ login: { step: 'ready' } });
  expect(await ask({ type: 'channel.chats' })).toMatchObject({ chats: [{ id: '5101', kind: 'private' }, { id: '-1002001', kind: 'group' }] });
  expect(await ask({ type: 'channel.check' })).toMatchObject({ check: { name: 'tg-work', result: 'ok' } });
  // Only the two secrets of this connection are ever asked for.
  expect(new Set(events.flatMap(event => event.type === 'channel.secret' ? [event.name] : []))).toEqual(new Set(['company.tg-work.apiHash', key]));
});

it('keeps the session when the keychain is locked', async () => {
  await signIn(start());
  const before = stored.get(key);
  locked = true;
  expect(await login(start())).toMatchObject({ type: 'channel.failed', reason: 'keychain' });
  expect(existsSync(join(telegramFolder(home, 'tg-work'), 'db', 'td.binlog'))).toBe(true);
  locked = false;
  expect(await login(start())).toMatchObject({ login: { step: 'ready' } });
  expect(stored.get(key)).toBe(before);
});

it('reads from its position, keeps private answers of the person and leaves out their other words in a group', async () => {
  const ask = start();
  await signIn(ask);
  server.write(5101, 5101, 'До подключения');
  const first = await read(ask, null);
  expect(first).toMatchObject({ posts: [], more: false });
  expect(JSON.parse(first.next)).toMatchObject({ account: '5100' });
  const question = server.write(-1002001, 5102, 'Кто выкладывает релиз?');
  server.reply(-1002001, 'Всем привет!');
  server.reply(-1002001, 'Я выкладываю.', question.id);
  server.write(5101, 5101, 'Когда релиз?');
  server.reply(5101, 'В пятницу.');
  const page = await read(ask, first.next);
  expect(page.posts.map(({ text, self, target }) => [text, self, target.channel === 'telegram' && target.peer])).toEqual([
    ['Когда релиз?', false, '5101'], ['В пятницу.', true, '5101'],
    ['Кто выкладывает релиз?', false, '5102'], ['Я выкладываю.', true, '5102'],
  ]);
  // Nothing new: the history of no chat is asked for.
  server.asked.length = 0;
  expect(await read(ask, page.next)).toMatchObject({ posts: [], next: page.next });
  expect(server.asked).not.toContain('getChatHistory');
});

it('reads a long absence in several pages and loses no chat', async () => {
  const ask = start({ pageLimit: 5 });
  await signIn(ask);
  const { next } = await read(ask, null);
  for (let i = 0; i < 7; i++) server.write(5101, 5101, 'Личное ' + i);
  server.write(-1002001, 5102, 'Групповое');
  const page = await read(ask, next);
  expect(page).toMatchObject({ more: true });
  expect(page.posts).toHaveLength(7);
  const rest = await read(ask, page.next);
  expect(rest).toMatchObject({ more: false });
  expect(rest.posts.map(post => post.text)).toEqual(['Групповое']);
});

it('refuses the position of another account', async () => {
  const ask = start();
  await signIn(ask);
  const { next } = await read(ask, null);
  expect(await ask({ type: 'channel.read', after: next.replace('"5100"', '"6200"') })).toMatchObject({ type: 'channel.failed', reason: 'account' });
});

it('says it is out of reach without a network instead of «nothing new»', async () => {
  const ask = start({ answerTimeoutMs: 120 });
  await signIn(ask);
  // Every chat has a last message, so TDLib could answer «nothing new» from its database.
  server.write(5101, 5101, 'Раньше');
  server.write(-1002001, 5102, 'Раньше');
  const { next } = await read(ask, null);
  server.network(false);
  expect(await ask({ type: 'channel.read', after: next })).toMatchObject({ reason: 'unreachable' });
  server.network(true);
  server.write(5101, 5101, 'Снова на связи');
  expect((await read(ask, next)).posts.map(post => post.text)).toEqual(['Снова на связи']);
});

it('tells about new messages, and about an edit only after the page with the message', async () => {
  const ask = start();
  await signIn(ask);
  const { next } = await read(ask, null);
  const question = server.write(5101, 5101, 'Когда релиз 2.4?');
  await vi.waitFor(() => expect(order.at(-1)).toBe('channel.changed'));
  order.length = 0;
  const page = read(ask, next);
  server.write(-1002002, 5102, 'Не выбранный чат');
  await page;
  server.edit(5101, question.id, 'Когда релиз 2.5?');
  await vi.waitFor(() => expect(order).toEqual(['channel.page', 'channel.revised']));
  expect(events.at(-1)).toMatchObject({ post: { text: 'Когда релиз 2.5?', revision: 2 } });
});

it('holds back an edit that arrives while the page with its message is still being read', async () => {
  let edit: (() => void) | undefined;
  const ask = start({ factory: () => options => {
    const client = server.factory(options);
    return { ...client, async invoke(request) {
      // The first chat is read, the second one is next: the message is known here, but not to the core.
      if (request._ === 'getChat' && request.chat_id === -1002001 && edit) { edit(); edit = undefined; await new Promise(resolve => setTimeout(resolve, 20)); }
      return client.invoke(request);
    } };
  } });
  await signIn(ask);
  const { next } = await read(ask, null);
  const question = server.write(5101, 5101, 'Когда релиз 2.4?');
  await vi.waitFor(() => expect(order.at(-1)).toBe('channel.changed'));
  order.length = 0;
  edit = () => server.edit(5101, question.id, 'Когда релиз 2.5?');
  await read(ask, next);
  await vi.waitFor(() => expect(order).toEqual(['channel.page', 'channel.revised']));
});

it('sends nothing before the sign-in and deletes the session and the key on leaving', async () => {
  const job: CommDispatch = { operation: '0c8f1a6e-2d3b-4c5d-8e9f-0a1b2c3d4e5f', digest: '7e'.repeat(32), text: 'В пятницу.',
    target: { channel: 'telegram', connection: 'tg-work', chat: '5101', peer: '5101', replyTo: '1048576' } };
  const ask = start();
  expect(await ask({ type: 'channel.send', job, deliver: true })).toMatchObject({ outcome: 'failed' });
  expect(await ask({ type: 'channel.send', job, deliver: false })).toMatchObject({ outcome: 'unknown' });
  await signIn(ask);
  expect(await ask({ type: 'channel.send', job, deliver: true })).toMatchObject({ outcome: { operation: job.operation } });
  expect(await ask({ type: 'channel.leave' })).toMatchObject({ type: 'channel.left', remote: true });
  expect(existsSync(telegramFolder(home, 'tg-work'))).toBe(false);
  expect([...stored.keys()]).toEqual(['company.tg-work.apiHash']);
  // The next step opens a new session.
  expect(await login(ask)).toMatchObject({ login: { step: 'phone' } });
  expect(server.sent(5101)).toHaveLength(1);
});

it('says so when TDLib is not in this build', async () => {
  const ask = start({ factory: () => { throw new Error('No library'); } });
  expect(await login(ask)).toMatchObject({ type: 'channel.failed', reason: 'incompatible' });
  expect(stored.has(key)).toBe(false);
});
