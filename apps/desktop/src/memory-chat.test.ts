import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultPolicy, noteReceipt, toolAuthority, type ToolTurn } from '@flow/mcp';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import type { MemoryAreas, MemoryBatchCard, MemoryBatchResult, MemoryChange, MemoryPage, ToolSubject } from '@flow/shared';
import { memoryTools } from './memory-tools';
import { processMemories } from './process-memory';

// S8-09: the notes of a person and of their chat, wired as in the released application.
const user = 'a'.repeat(64), other = 'b'.repeat(64), generation = 1;
const endpoint = { port: 4000, token: 'c'.repeat(64) };
let db: Storage, home: string, owner: string | undefined, session: string;
let memories: ReturnType<typeof processMemories>, authority: ReturnType<typeof toolAuthority>, turn: ToolTurn;
const redactor = createRedactor();
redactor.protect('contact-control');

const decided = vi.fn();
const open = () => openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
function start() {
  memories = processMemories(home, db, { owner: () => owner, sessionId: () => session, decided }, redactor, { query: vi.fn() }, vi.fn(), undefined,
    () => [{ id: 'digest', name: 'Сводка ошибок' }]);
  const tools = memoryTools(home, db, memories);
  authority = toolAuthority({ current: () => true, operations: () => tools, policy: (_, name) => defaultPolicy(name),
    sensitive: redactor.containsSecret, audit: item => db.permissions.audit(item) });
}
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-chat-notes-')));
  for (const dir of ['state', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents']) mkdirSync(join(home, dir), { recursive: true });
  db = await open();
  owner = user;
  session = randomUUID();
  start();
});
afterEach(() => { vi.restoreAllMocks(); decided.mockReset(); authority.clear(); db.close(); rmSync(home, { recursive: true, force: true }); });

/** One turn of a chat. The subject is what the core gives; the arguments are the agent's. */
function chat(patch: Partial<ToolSubject> = {}) {
  const conversation = randomUUID();
  db.chats.store(user, conversation, { kind: 'personal' }, [{ role: 'user', text: 'Прочитай почту' }]);
  turn = { links: [] };
  const receipts = turn;
  const subject: ToolSubject = { role: 'chat', area: 'personal', conversation, externalContext: true, account: user, session, threadId: randomUUID(), ...patch };
  const { lease } = authority.issue(endpoint, subject, { completed: (name, args, result) => { noteReceipt(receipts, name, args, result); } });
  const frame = () => ({ ticket: randomUUID(), session: subject.session, threadId: subject.threadId, grantToken: lease.grantToken });
  return { conversation, turn: receipts,
    async tools() { const reply = await authority.respond(frame()); return reply.type === 'list' ? reply.tools.map(tool => tool.name) : []; },
    async call(name: string, args: Record<string, unknown>) {
      const reply = await authority.respond({ ...frame(), call: { name, arguments: args } });
      return reply.type === 'output' ? reply.data : reply.type;
    } };
}
const invoke = <T>(channel: keyof typeof memories.handlers, input: object = {}) =>
  (memories.handlers[channel] as (input: object) => T)({ generation, ...input });
const cards = () => invoke<MemoryBatchCard[]>('inbox.memoryBatches');
const decide = (input: object) => invoke<MemoryBatchResult>('inbox.decideMemoryBatch', { input });
const receipt = ({ id, version, digest }: MemoryBatchCard) => ({ id, version, digest });
const list = (input: object = {}) => invoke<MemoryPage>('memory.list', input);
const areas = () => invoke<MemoryAreas>('memory.areas') as Extract<MemoryAreas, { state: 'ready' }>;
const add = (input: object) => invoke<MemoryChange>('memory.add', input);
const file = (name: string) => readFileSync(join(home, 'memory', name), 'utf8');

const letters = Array.from({ length: 20 }, (_, i) => `Письмо ${i + 1} от <vera@shop.test>\nПроект ${i === 6 ? 'Альфа' : 'Бета'}: этап ${i + 1} согласован.`);

it('keeps a summary of the mail with one decision and finds it later by a question', async () => {
  const { tools, call, conversation, turn } = chat();
  expect((await tools()).sort()).toEqual(['memory_get', 'memory_list', 'memory_save', 'memory_search']);
  expect(await call('memory_save', { topic: 'Почта', items: letters })).toEqual({ status: 'waiting', topic: 'Почта', notes: 20, cardId: expect.any(String) });
  const [card, ...more] = cards();
  expect(more).toEqual([]);
  // The card stands under the answer through the same link as any other decision.
  expect(turn.links).toEqual([{ kind: 'decision', cardId: card!.id }]);
  expect(card).toMatchObject({ kind: 'memoryBatch', status: 'pending', title: 'Почта', scope: { kind: 'topic', key: 'pochta' }, by: 'chat',
    source: { kind: 'chat', id: conversation, session: conversation, external: 'yes', internal: false } });
  expect(card!.items[0]!.text).toBe('Письмо 1 от ‹vera@shop.test› Проект Бета: этап 1 согласован.');
  // Nothing is written, listed or found before the person decides.
  expect(existsSync(join(home, 'memory/topics'))).toBe(false);
  expect([list().total, list().pending, areas().pending, invoke<unknown[]>('inbox.memory')]).toEqual([0, 1, 1, []]);
  expect(await chat().call('memory_search', { query: 'Альфа' })).toEqual({ items: [], count: 0 });
  expect(decided).not.toHaveBeenCalled();
  expect(decide({ ...receipt(card!), decision: 'approve' })).toEqual({ ok: true, outcome: 'saved' });
  // The agent of that conversation learns the decision and may go on with the rest of the request.
  expect(decided.mock.calls).toEqual([[conversation, { go: true, text: 'Человек согласился с карточкой ' + card!.id + ': записи сохранены, всего 20.',
    shown: 'Сохранено в дело «Почта», заметок: 20.' }]]);
  expect(cards()).toEqual([]);
  expect(file('topics/pochta.md')).toContain('title: Почта');
  expect(list({ kind: 'topic', key: 'pochta' }).total).toBe(20);

  const later = chat();
  const found = await later.call('memory_search', { query: 'какой прогресс по проекту Альфе?' }) as { items: { id: string }[] };
  expect(found.items[0]).toEqual({ id: card!.items[6]!.id, kind: 'topic', title: 'Почта', date: new Date().toLocaleDateString('sv'), external: true,
    fragment: 'Письмо 7 от ‹vera@shop.test› Проект Альфа: этап 7 согласован.' });
  expect(await later.call('memory_get', { ids: [found.items[0]!.id, 'm-unknown'] })).toMatchObject({ count: 1, items: [{ text: card!.items[6]!.text }] });
  expect(await later.call('memory_list', {})).toMatchObject({ areas: [{ kind: 'topic', title: 'Почта', notes: 20 }] });
  expect(await later.call('memory_list', { topic: 'почта' })).toMatchObject({ topic: 'Почта', total: 20, count: 20 });
  expect(await later.call('memory_list', { topic: 'Отпуск' })).toMatchObject({ count: 0, error: 'topic' });
  expect(await later.call('memory_save', { topic: 'почта', items: letters.slice(0, 2) })).toEqual({ status: 'known', topic: 'Почта' });
});

it('saves exactly what the person left on the card, and nothing after a stale or repeated decision', async () => {
  const { call } = chat();
  await call('memory_save', { topic: 'Проект Альфа', items: ['Первая.', 'Вторая.', 'Третья.'], until: '2099-01-31' });
  const [card] = cards();
  const [first, second, third] = card!.items;
  const refused = (items: object[]) => decide({ ...receipt(card!), decision: 'approve', items });
  expect(refused([{ id: first!.id, text: 'password: hunter2' }])).toEqual({ ok: false, reason: 'secret', item: first!.id });
  expect(refused([first!, { id: second!.id, text: 'я'.repeat(1201) }])).toEqual({ ok: false, reason: 'long', item: second!.id });
  expect(() => refused([{ id: 'm-other', text: 'Чужая.' }])).toThrow();
  expect(() => decide({ ...receipt(card!), digest: other, decision: 'approve' })).toThrow('Stale');
  expect([list().total, cards().length]).toEqual([0, 1]);
  expect(refused([{ id: third!.id, text: 'Третья,\nс правкой.' }, first!])).toEqual({ ok: true, outcome: 'saved' });
  expect(list().items.map(row => row.entry)).toMatchObject([
    { text: 'Третья, с правкой.', confirmedBy: 'user', expiresAt: '2099-01-31T23:59:59.999Z' }, { text: 'Первая.' }]);
  expect(() => decide({ ...receipt(card!), decision: 'approve' })).toThrow();
  // A refused save may be offered again: the person asked for it.
  await call('memory_save', { topic: 'Проект Альфа', items: ['Вторая.'] });
  expect(decide({ ...receipt(cards()[0]!), decision: 'reject' })).toEqual({ ok: true, outcome: 'rejected' });
  expect(decided.mock.lastCall).toEqual([expect.any(String), { text: expect.stringContaining('ничего не сохранено'), shown: 'Отклонено: заметки для дела «Проект Альфа».' }]);
  expect(await call('memory_save', { topic: 'Проект Альфа', items: ['Вторая.'] })).toMatchObject({ status: 'waiting', notes: 1 });
  expect(await call('memory_save', { topic: 'Проект Альфа', items: ['Вторая.'] })).toEqual({ status: 'known', topic: 'Проект Альфа' });
  expect(cards()).toHaveLength(1);
});

it('tells the agent which notes to correct, and keeps two cards of one matter independent', async () => {
  const { call } = chat();
  expect(await call('memory_save', { topic: 'Почта', items: ['Верно.', 'Пароль — password: hunter2', ' \n '] })).toEqual({ error: 'text', rejected: [2, 3] });
  expect(await call('memory_save', { topic: '—', items: ['Верно.'] })).toEqual({ error: 'topic' });
  expect(await call('memory_save', { topic: 'Почта', items: ['Верно.'], until: '2020-01-01' })).toEqual({ error: 'until' });
  // The same for a secret of the vault: the answer names the note and repeats nothing.
  expect(await call('memory_save', { topic: 'Почта', items: ['Верно.', 'contact-control'] })).toEqual({ error: 'text', rejected: [2] });
  expect(await call('memory_save', { topic: 'contact-control', items: ['Верно.'] })).toEqual({ error: 'topic' });
  expect(await call('memory_search', { query: 'contact-control' })).toBe('refused');
  expect(cards()).toEqual([]);
  await call('memory_save', { topic: 'Почта', items: ['Одно длинное письмо. '.repeat(100)] });
  await call('memory_save', { topic: 'Pochta', items: ['Другое дело с похожим именем.'] });
  await call('memory_save', { topic: 'Почта', items: ['Ещё одно письмо.'] });
  expect(cards().map(card => [card.scope.key, card.items.length]).sort()).toEqual([['pochta', 1], ['pochta', 2], ['pochta-2', 1]]);
  for (const card of cards()) expect(decide({ ...receipt(card), decision: 'approve' })).toEqual({ ok: true, outcome: 'saved' });
  expect(areas().areas.filter(area => area.scope.kind === 'topic').map(({ title, count }) => [title, count])).toEqual([['Pochta', 1], ['Почта', 3]]);
});

it('finishes an approved card after a crash without writing its notes twice', async () => {
  await chat().call('memory_save', { topic: 'Почта', items: ['Раз.', 'Два.'] });
  const { inbox } = memories.session().index;
  const finish = vi.spyOn(inbox, 'finishBatch').mockImplementationOnce(() => { throw new Error('Interrupted'); });
  expect(() => decide({ ...receipt(cards()[0]!), decision: 'approve' })).toThrow('Interrupted');
  finish.mockRestore();
  authority.clear();
  db.close();
  db = await open();
  start();
  const [card] = cards();
  expect(card).toMatchObject({ status: 'applying' });
  // The notes are in the file, so it is too late to refuse them on the card; they can be forgotten.
  expect(decide({ ...receipt(card!), decision: 'reject' })).toEqual({ ok: true, outcome: 'saved' });
  expect(list().items.map(row => row.entry.text)).toEqual(['Раз.', 'Два.']);
  expect(cards()).toEqual([]);
});

it('keeps a card that cannot be written yet, and says which file is in the way', async () => {
  const { call } = chat();
  await call('memory_save', { topic: 'Почта', items: ['Письмо.'] });
  mkdirSync(join(home, 'memory/topics'));
  writeFileSync(join(home, 'memory/topics/pochta.md'), '---\nscope: topic\ntopic: other\n---\n');
  expect(decide({ ...receipt(cards()[0]!), decision: 'approve' })).toEqual({ ok: false, reason: 'file' });
  expect(list().problems).toEqual([{ file: 'memory/topics/pochta.md', reason: 'area' }]);
  expect(cards()[0]!.status).toBe('pending');
  rmSync(join(home, 'memory/topics/pochta.md'));
  expect(decide({ ...receipt(cards()[0]!), decision: 'approve' })).toEqual({ ok: true, outcome: 'saved' });
});

it('gives the tools of notes to the ordinary chat only, without people, expired notes or closed repositories', async () => {
  expect(add({ target: { kind: 'people' }, text: 'Олег отвечает за оплату.' }).ok).toBe(true);
  expect(add({ target: { kind: 'user' }, text: 'Оплата — в рублях.' }).ok).toBe(true);
  expect(add({ target: { kind: 'workflow', key: 'digest' }, text: 'Оплата падает ночью.', expiresAt: '2020-01-01T00:00:00.000Z' }).ok).toBe(true);
  writeFileSync(join(home, 'memory/repos/checkout.md'), '- Оплата лежит в `pay.ts`.\n');
  const { call } = chat();
  expect(await call('memory_search', { query: 'оплата' })).toMatchObject({ count: 1, items: [{ kind: 'user', title: 'Предпочтения' }] });
  expect(await call('memory_search', { query: 'оплата', kind: 'people' })).toBe('refused');
  expect(await call('memory_propose', { kind: 'workflow', category: 'fact', text: 'Текст.', reason: 'Причина.' })).toBe('refused');
  // The person sees all of them; the note of a repository without a connection is marked.
  const items = list().items;
  expect(items).toHaveLength(4);
  expect(items.filter(row => row.closed).map(row => row.entry.scope)).toEqual([{ kind: 'repo', key: 'checkout' }]);
  const text = items.find(row => row.closed)!;
  expect(invoke<MemoryChange>('memory.forget', { input: { id: text.entry.id, revision: text.revision } }).ok).toBe(true);
  for (const patch of [{ area: 'mcp' as const, conversation: undefined }, { area: 'browser' as const, conversation: undefined }, { area: undefined, conversation: undefined },
    { conversation: undefined }, { account: other }, { session: randomUUID() }]) {
    const foreign = chat(patch);
    expect(await foreign.call('memory_search', { query: 'оплата' }), JSON.stringify(patch)).toBe('refused');
    expect(await foreign.call('memory_save', { topic: 'Почта', items: ['Письмо.'] }), JSON.stringify(patch)).toBe('refused');
  }
  expect(cards()).toEqual([]);
});

it('saves the own note of the person at once, into an area of the list or a new matter', async () => {
  expect(add({ target: { kind: 'topic', title: 'Ремонт кухни' }, text: 'Плитку привезут\n12 января.' })).toEqual({ ok: true, id: expect.any(String), scope: { kind: 'topic', key: 'remont-kuhni' } });
  expect(add({ target: { kind: 'topic', title: 'ремонт кухни' }, text: 'Плитка пришла.' })).toMatchObject({ scope: { key: 'remont-kuhni' } });
  const target = { kind: 'topic', key: 'remont-kuhni' } as const;
  expect(add({ target, text: 'Плитка пришла.' })).toEqual({ ok: false, reason: 'duplicate' });
  expect(add({ target: { kind: 'topic', key: 'unknown' }, text: 'Текст.' })).toEqual({ ok: false, reason: 'area' });
  expect(add({ target: { kind: 'agent', key: 'nobody' }, text: 'Текст.' })).toEqual({ ok: false, reason: 'area' });
  expect(add({ target, text: '\u200b' })).toEqual({ ok: false, reason: 'text' });
  expect(add({ target, text: 'contact-control' })).toEqual({ ok: false, reason: 'secret' });
  expect(add({ target, text: 'я'.repeat(1300) })).toEqual({ ok: false, reason: 'long' });
  const { conversation } = chat();
  expect(add({ target, text: 'Из ответа.', session: conversation }).ok).toBe(true);
  expect(() => add({ target, text: 'Из чужого ответа.', session: randomUUID() })).toThrow();
  const rows = invoke<MemoryPage>('memory.search', { text: 'плитку привезут' }).items;
  expect(rows[0]!.entry).toMatchObject({ text: 'Плитку привезут 12 января.', confirmedBy: 'user', source: { kind: 'chat', id: 'manual' } });
  expect(list().items.find(row => row.entry.text === 'Из ответа.')!.entry.source).toMatchObject({ kind: 'chat', id: conversation, session: conversation, external: 'yes' });
  // A forgotten note may be written again.
  const ref = { id: rows[0]!.entry.id, revision: rows[0]!.revision };
  expect(invoke('memory.update', { input: { ...ref, text: 'я'.repeat(1300), pinned: true, expiresAt: null } })).toEqual({ ok: false, reason: 'long' });
  expect(invoke<MemoryChange>('memory.forget', { input: ref }).ok).toBe(true);
  expect(invoke('memory.forget', { input: ref })).toEqual({ ok: false, reason: 'changed' });
  expect(add({ target, text: 'Плитку привезут 12 января.' }).ok).toBe(true);
  expect(areas().areas.map(({ scope, title, count }) => [scope.kind, title, count])).toEqual([['user', 'Предпочтения', 0], ['people', 'Люди', 0],
    ['topic', 'Ремонт кухни', 3], ['workflow', 'Сводка ошибок', 0], ['agent', 'Разработчик', 0], ['agent', 'Ревьюер', 0], ['agent', 'Аналитик', 0]]);
});

it('opens a folder with files written by hand, and says why the notes are closed', () => {
  writeFileSync(join(home, 'memory/user.md'), '- Пиши коротко.\n');
  owner = undefined;
  expect(areas()).toEqual({ state: 'signedOut' });
  owner = user;
  expect(areas()).toMatchObject({ state: 'ready', problems: [] });
  expect(list().items[0]!.entry.text).toBe('Пиши коротко.');
  // The first owner keeps the folder, also without files.
  owner = other;
  expect(areas()).toEqual({ state: 'otherOwner' });
  expect(() => list()).toThrow();
});

it('names the weekly notes of the mail in words', () => {
  writeFileSync(join(home, 'memory/workflows/daily-mail-2026-12-21.md'), '- 2026-12-22 · Вера · Договор — подписан.\n');
  expect(areas().areas.find(area => area.count)).toMatchObject({ title: 'Почта, неделя с 21.12.2026', count: 1 });
});
