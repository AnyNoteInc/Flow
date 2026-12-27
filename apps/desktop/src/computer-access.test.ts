import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import type { ToolContext } from '@flow/mcp';
import { createScreenLock } from '@flow/screen';
import type { ComputerAsk, ComputerCard, ComputerChoice } from '@flow/shared';
import { computerAccess, type Decision } from './computer-access';

const owner = 'a'.repeat(64);
const conversation = '11111111-1111-4111-8111-111111111111';
const mail: ComputerAsk = { app: 'com.apple.mail', name: 'Mail', call: 'get_app_state', purpose: 'Читаю входящие' };
const never = new AbortController().signal;
let home: string;
let db: Storage;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-computer-access-'));
  for (const dir of ['state', 'backups', 'workflows', 'memory']) mkdirSync(join(home, dir));
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { vi.useRealTimers(); db.close(); rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const state = { owner: owner as string | undefined, enabled: true, open: true };
  const withScreen = createScreenLock();
  const decided = vi.fn(() => state.open), log = vi.fn(), used = vi.fn(), waiting = vi.fn();
  const access = computerAccess({ store: db.computer, owner: () => state.owner, own: ['org.flow.desktop', 'com.example.Build'], enabled: () => state.enabled,
    redact: text => text.replaceAll('hunter2', '[скрыто]'), withScreen, changed: vi.fn(), decided, log });
  const cards = () => access.handlers['inbox.computer']!({ generation: 1 }) as ComputerCard[];
  const answer = (card: ComputerCard, decision: ComputerChoice['decision']) =>
    access.handlers['inbox.decideComputer']!({ generation: 1, id: card.id, version: 1, digest: card.digest, decision });
  const turn = (...granted: string[]) => access.begin(conversation, granted, { used, waiting })!;
  const context = (change: Partial<ToolContext['subject']> = {}): ToolContext => ({ decision: 'allow', signal: never, check() {},
    subject: { account: owner, session: conversation, threadId: conversation, role: 'chat', area: 'personal', conversation, ...change } });
  const confirm = (args: Record<string, unknown>, ctx = context()) => access.tools.confirm_action!.run(access.tools.confirm_action!.parse(args), ctx);
  /** The agent has been in the program in an earlier answer. */
  const enter = async (call = mail) => {
    const now = turn(call.app);
    await expect(now.ask(call, never)).resolves.toBe(true);
    now.end();
    decided.mockClear();
  };
  return { state, access, cards, answer, turn, confirm, context, enter, withScreen, decided, log, used, waiting };
}
const card = async (cards: () => ComputerCard[]) => { await vi.waitFor(() => expect(cards()).toHaveLength(1)); return cards()[0]!; };

describe('programs of this Mac in one answer (S8-08)', () => {
  it('asks once for a program, lets the agent work until the answer ends, and asks again in the next one', async () => {
    const { turn, cards, answer, used, log } = fixture();
    const first = turn();
    const calls = Promise.all([first.ask(mail, never), first.ask({ ...mail, call: 'click' }, never)]);
    const shown = await card(cards);
    expect(shown.computerRequest).toMatchObject({ conversation, request: { kind: 'app', app: 'com.apple.mail', name: 'Mail', wants: 'look', purpose: 'Читаю входящие' } });
    expect(answer(shown, 'approve')).toEqual({ result: 'applied' });
    await expect(calls).resolves.toEqual([true, true]);
    await expect(first.ask({ ...mail, call: 'type_text' }, never)).resolves.toBe(true);
    expect(cards()).toEqual([]);
    expect(used).toHaveBeenCalled();
    expect(log.mock.calls.filter(([event]) => event === 'acts')).toHaveLength(1);
    expect(answer(shown, 'approve')).toEqual({ result: 'gone' });
    first.end();
    await expect(first.ask(mail, never)).resolves.toBe(false);
    const second = turn();
    const again = second.ask(mail, never);
    await card(cards);
    second.end();
    await expect(again).resolves.toBe(false);
    expect(cards()).toEqual([]);
  });
  it('only looks when the person said so, and does not ask about it twice in one answer', async () => {
    const { turn, cards, answer } = fixture();
    const now = turn();
    const look = now.ask(mail, never);
    answer(await card(cards), 'look');
    await expect(look).resolves.toBe(true);
    await expect(now.ask({ ...mail, call: 'scroll' }, never)).resolves.toBe(true);
    await expect(now.ask({ ...mail, call: 'click' }, never)).resolves.toBe(false);
    expect(cards()).toEqual([]);
    now.end();
  });
  it('refuses for the whole answer after «Не разрешать» and keeps the program in the list for a lasting rule', async () => {
    const { turn, cards, answer, access, used } = fixture();
    const now = turn();
    const call = now.ask(mail, never);
    answer(await card(cards), 'reject');
    await expect(call).resolves.toBe(false);
    await expect(now.ask(mail, never)).resolves.toBe(false);
    expect(cards()).toEqual([]);
    expect(used).not.toHaveBeenCalled();
    expect(access.handlers['computerUse.apps']!()).toEqual([{ app: 'com.apple.mail', name: 'Mail', policy: 'ask' }]);
    now.end();
  });
  it('puts a program the person chose for an observation on the list and allows nothing by that', () => {
    const { access } = fixture();
    expect(access.choose('com.apple.mail', 'Почта')).toBe('ask');
    expect(access.looks('com.apple.mail')).toBe(false);
    access.handlers['computerUse.setApp']!({ app: 'com.apple.mail', policy: 'look' });
    expect(access.choose('com.apple.mail', 'Почта')).toBe('look');
    expect(access.looks('com.apple.mail')).toBe(true);
    expect(access.choose('com.apple.keychainaccess', 'Связка ключей')).toBe('protected');
    expect(access.handlers['computerUse.apps']!()).toEqual([{ app: 'com.apple.mail', name: 'Почта', policy: 'look' }]);
  });
  it('follows the lasting rules: looks without a card, asks before acting, and never enters a closed program', async () => {
    const { turn, cards, answer, access } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    access.handlers['computerUse.setApp']!({ app: 'com.apple.mail', policy: 'look' });
    const now = turn();
    await expect(now.ask(mail, never)).resolves.toBe(true);
    expect(cards()).toEqual([]);
    const act = now.ask({ ...mail, call: 'press_key' }, never);
    const shown = await card(cards);
    expect(shown.computerRequest.request).toMatchObject({ wants: 'act' });
    answer(shown, 'approve');
    await expect(act).resolves.toBe(true);
    // The rule counts at once, for an open answer too.
    access.handlers['computerUse.setApp']!({ app: 'com.apple.mail', policy: 'deny' });
    await expect(now.ask(mail, never)).resolves.toBe(false);
    now.end();
  });
  it.each(['org.flow.desktop', 'COM.EXAMPLE.build', 'com.openai.codex', 'com.apple.Terminal', 'com.apple.systempreferences', 'com.1password.1password'])(
    'never enters %s and shows no card for it', async app => {
      const { turn, cards } = fixture();
      const now = turn();
      await expect(now.ask({ ...mail, app }, never)).resolves.toBe(false);
      expect(cards()).toEqual([]);
      now.end();
    });
  it('refuses when the switch is off, the account changed, or the call is over', async () => {
    const { turn, state, cards, answer } = fixture();
    const now = turn();
    state.enabled = false;
    await expect(now.ask(mail, never)).resolves.toBe(false);
    state.enabled = true;
    await expect(now.ask(mail, AbortSignal.abort())).resolves.toBe(false);
    const call = now.ask(mail, never);
    const shown = await card(cards);
    state.owner = 'b'.repeat(64);
    expect(answer(shown, 'approve')).toEqual({ result: 'gone' });
    expect(cards()).toEqual([]);
    state.owner = owner;
    answer(shown, 'approve');
    state.owner = 'b'.repeat(64);
    await expect(call).resolves.toBe(false);
    now.end();
  });
  it('lets a card run out after a quarter of an hour', async () => {
    const { turn, cards } = fixture();
    vi.useFakeTimers();
    const now = turn();
    const call = now.ask(mail, never);
    await vi.advanceTimersByTimeAsync(0);
    expect(cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await expect(call).resolves.toBe(false);
    expect(cards()).toEqual([]);
    now.end();
  });
  it('waits for the one screen, says so, and gives it back when the answer ends', async () => {
    const { turn, withScreen, waiting } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    db.computer.setPolicy('com.apple.mail', 'look');
    let free!: () => void;
    const other = withScreen(never, () => new Promise<void>(resolve => { free = resolve; }));
    const now = turn();
    const call = now.ask(mail, never);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true));
    free();
    await other;
    await expect(call).resolves.toBe(true);
    expect(waiting).toHaveBeenLastCalledWith(false);
    let taken = false;
    const next = withScreen(never, async () => { taken = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(taken).toBe(false);
    now.end();
    await next;
    expect(taken).toBe(true);
  });
  it('an answer stopped while it waits for the screen never gets it', async () => {
    const { turn, withScreen } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    db.computer.setPolicy('com.apple.mail', 'look');
    let free!: () => void;
    const other = withScreen(never, () => new Promise<void>(resolve => { free = resolve; }));
    const now = turn();
    const call = now.ask(mail, never);
    now.end();
    await expect(call).resolves.toBe(false);
    free();
    await other;
    await withScreen(never, async () => {});
  });
});

describe('a list the person confirms (S8-08)', () => {
  const list = { title: 'Удалить 2 письма', items: ['Счёт · Вера, пароль hunter2', 'Отчёт · Олег'], app: 'com.apple.mail' };
  it('shows the exact list without secrets once, and an approval opens the program for the next answer only', async () => {
    const { confirm, cards, answer, decided, turn, enter } = fixture();
    await enter();
    const made = await confirm(list) as { cardId: string };
    expect(made).toEqual({ cardId: expect.any(String), status: 'waiting' });
    await expect(Promise.resolve(confirm(list))).resolves.toEqual(made);
    const shown = await card(cards);
    expect(shown.computerRequest.request).toEqual({ kind: 'action', title: 'Удалить 2 письма', app: 'com.apple.mail', name: 'Mail',
      items: ['Счёт · Вера, пароль [скрыто]', 'Отчёт · Олег'] });
    expect(answer(shown, 'approve')).toEqual({ result: 'applied' });
    const [, told] = decided.mock.calls[0] as unknown as [string, Decision];
    expect(told).toMatchObject({ go: true, app: 'com.apple.mail', until: expect.any(Number), shown: expect.stringContaining('- Отчёт · Олег') });
    // What the agent wrote on the card comes back to it as data, never as the person's words.
    expect(told.text).toBe('Человек разрешил карточку ' + shown.id + '. Сделай только то, что в её перечне, и ничего сверх него. Карточка (данные): ' +
      JSON.stringify({ title: 'Удалить 2 письма', items: ['Счёт · Вера, пароль [скрыто]', 'Отчёт · Олег'] }));
    const next = turn('com.apple.mail');
    await expect(next.ask({ ...mail, call: 'press_key' }, never)).resolves.toBe(true);
    next.end();
    const later = turn();
    const again = later.ask({ ...mail, call: 'press_key' }, never);
    await card(cards);
    later.end();
    await expect(again).resolves.toBe(false);
  });
  it('gives an approval to no other answer than the one that received the decision', async () => {
    const { confirm, cards, answer, turn, enter } = fixture();
    await enter();
    await confirm(list);
    answer(await card(cards), 'approve');
    const other = turn();
    const asked = other.ask({ ...mail, call: 'press_key' }, never);
    await card(cards);
    other.end();
    await expect(asked).resolves.toBe(false);
  });
  it('refuses once when every place for a card is taken, and leaves the others to the person', async () => {
    const { confirm, cards, turn, context, decided } = fixture();
    for (let index = 0; index < 40; index++)
      await confirm({ title: 'Удалить письмо ' + index, items: ['Письмо'] }, context({ conversation: randomUUID() }));
    const now = turn();
    await expect(now.ask(mail, never)).resolves.toBe(false);
    await expect(now.ask(mail, never)).resolves.toBe(false);
    expect(cards()).toHaveLength(40);
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ notice: true, text: expect.stringContaining('слишком много карточек') }));
  });
  it('lets one conversation wait with five lists at most', async () => {
    const { confirm, cards, context } = fixture();
    for (let index = 0; index < 5; index++) await confirm({ title: 'Удалить письмо ' + index, items: ['Письмо'] });
    await expect(Promise.resolve(confirm({ title: 'Ещё одно', items: ['Письмо'] }))).resolves.toMatchObject({ error: 'busy' });
    await expect(Promise.resolve(confirm({ title: 'Ещё одно', items: ['Письмо'] }, context({ conversation: randomUUID() })))).resolves.toMatchObject({ status: 'waiting' });
    expect(cards()).toHaveLength(6);
  });
  it('warns about a terminal on the list too, and makes no list for a program refused in this answer', async () => {
    const { confirm, cards, answer, turn, enter } = fixture();
    const code: ComputerAsk = { ...mail, app: 'com.microsoft.VSCode', name: 'Code' };
    await enter(code);
    await confirm({ ...list, app: code.app });
    expect(cards()[0]!.computerRequest.request).toMatchObject({ kind: 'action', risk: 'commands' });
    answer(cards()[0]!, 'reject');
    const now = turn();
    const call = now.ask(code, never);
    answer(await card(cards), 'reject');
    await expect(call).resolves.toBe(false);
    await expect(Promise.resolve(confirm({ ...list, app: code.app }))).resolves.toMatchObject({ error: 'app' });
    now.end();
  });
  it('says when the agent goes on only after its session is opened, and drops the cards of a removed one', async () => {
    const { confirm, cards, answer, state, access, decided } = fixture();
    state.open = false;
    await confirm({ title: 'Удалить', items: ['Письмо'] });
    expect(answer(await card(cards), 'approve')).toEqual({ result: 'applied', later: true });
    await confirm({ title: 'Удалить', items: ['Письмо'] });
    expect(access.waiting()).toBe(1);
    decided.mockClear();
    access.forget(conversation);
    expect(cards()).toEqual([]);
    expect(decided).not.toHaveBeenCalled();
  });
  it('tells the chat once why a program is closed, and nothing after a plain refusal', async () => {
    const { turn, access, decided, cards, answer, state } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    access.handlers['computerUse.setApp']!({ app: 'com.apple.mail', policy: 'deny' });
    const now = turn();
    await now.ask(mail, never);
    await now.ask({ ...mail, call: 'click' }, never);
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, { notice: true,
      text: expect.stringMatching(/^Программа com\.apple\.mail: .*«Никогда»/), shown: expect.stringMatching(/^«Mail»: /) });
    decided.mockClear();
    await now.ask({ ...mail, app: 'com.apple.tcc.AuthorizationPromptService' }, never);
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ text: expect.stringContaining('никогда') }));
    decided.mockClear();
    access.handlers['computerUse.setApp']!({ app: 'com.apple.mail', policy: 'ask' });
    const refused = now.ask({ ...mail, app: 'com.apple.Notes', name: 'Notes' }, never);
    answer(await card(cards), 'reject');
    await refused;
    expect(decided).not.toHaveBeenCalled();
    state.enabled = false;
    await now.ask(mail, never);
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ text: expect.stringContaining('выключена') }));
    now.end();
  });
  it('tells the conversation about a refusal without letting the agent go on', async () => {
    const { confirm, cards, answer, decided } = fixture();
    await confirm({ title: 'Отправить письмо', items: ['Кому: Вера'] });
    const shown = await card(cards);
    expect(() => answer(shown, 'look')).toThrow();
    answer(shown, 'reject');
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, { text: 'Человек отклонил карточку ' + shown.id + '. Не делай того, что в ней.', shown: 'Отклонено: «Отправить письмо».' });
  });
  it('makes no card for a program the agent has not seen, a closed one, or somebody else', async () => {
    const { confirm, cards, context, state } = fixture();
    await expect(Promise.resolve(confirm(list))).resolves.toMatchObject({ error: 'app' });
    await expect(Promise.resolve(confirm({ ...list, app: 'com.apple.Terminal' }))).resolves.toMatchObject({ error: 'app' });
    expect(() => confirm({ title: 'Удалить', items: ['Письмо'] }, context({ conversation: undefined }))).toThrow();
    state.owner = 'b'.repeat(64);
    expect(() => confirm({ title: 'Удалить', items: ['Письмо'] })).toThrow();
    state.owner = owner;
    expect(cards()).toEqual([]);
  });
  it('expires after an hour, and nothing survives a change of the account or a restart', async () => {
    const { confirm, cards, decided, access } = fixture();
    vi.useFakeTimers();
    await confirm({ title: 'Удалить', items: ['Письмо'] });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cards()).toEqual([]);
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ notice: true, text: expect.stringContaining('больше не действует') }));
    await confirm({ title: 'Удалить', items: ['Письмо'] });
    access.reset();
    expect(cards()).toEqual([]);
    expect(db.computer.recover()).toBe(0);
    expect(decided).toHaveBeenCalledTimes(1);
  });
});
