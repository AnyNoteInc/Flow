import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import type { ToolContext } from '@flow/mcp';
import { createScreenLock } from '@flow/screen';
import type { ComputerAsk, ComputerCard, ComputerChoice } from '@flow/shared';
import { computerAccess } from './computer-access';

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
  const state = { owner: owner as string | undefined, enabled: true };
  const withScreen = createScreenLock();
  const decided = vi.fn(), log = vi.fn(), used = vi.fn(), waiting = vi.fn();
  const access = computerAccess({ store: db.computer, owner: () => state.owner, own: ['org.flow.desktop', 'com.example.Build'], enabled: () => state.enabled,
    redact: text => text.replaceAll('hunter2', '[скрыто]'), withScreen, changed: vi.fn(), decided, log });
  const cards = () => access.handlers['inbox.computer']!({ generation: 1 }) as ComputerCard[];
  const answer = (card: ComputerCard, decision: ComputerChoice['decision']) =>
    access.handlers['inbox.decideComputer']!({ generation: 1, id: card.id, version: 1, digest: card.digest, decision });
  const turn = (...granted: string[]) => access.begin(conversation, granted, { used, waiting })!;
  const context = (change: Partial<ToolContext['subject']> = {}): ToolContext => ({ decision: 'allow', signal: never, check() {},
    subject: { account: owner, session: conversation, threadId: conversation, role: 'chat', area: 'personal', conversation, ...change } });
  const confirm = (args: Record<string, unknown>, ctx = context()) => access.tools.confirm_action!.run(access.tools.confirm_action!.parse(args), ctx);
  return { state, access, cards, answer, turn, confirm, context, withScreen, decided, log, used, waiting };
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
    const { confirm, cards, answer, decided, turn } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    const made = await confirm(list) as { cardId: string };
    expect(made).toEqual({ cardId: expect.any(String), status: 'waiting' });
    await expect(Promise.resolve(confirm(list))).resolves.toEqual(made);
    const shown = await card(cards);
    expect(shown.computerRequest.request).toEqual({ kind: 'action', title: 'Удалить 2 письма', app: 'com.apple.mail', name: 'Mail',
      items: ['Счёт · Вера, пароль [скрыто]', 'Отчёт · Олег'] });
    expect(answer(shown, 'approve')).toEqual({ result: 'applied' });
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.stringContaining('- Отчёт · Олег'), true, 'com.apple.mail');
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
    const { confirm, cards, answer, turn } = fixture();
    db.computer.met('com.apple.mail', 'Mail');
    await confirm(list);
    answer(await card(cards), 'approve');
    const other = turn();
    const asked = other.ask({ ...mail, call: 'press_key' }, never);
    await card(cards);
    other.end();
    await expect(asked).resolves.toBe(false);
  });
  it('refuses once when every place for a card is taken, and leaves the others to the person', async () => {
    const { confirm, cards, turn } = fixture();
    for (let index = 0; index < 40; index++) await confirm({ title: 'Удалить письмо ' + index, items: ['Письмо'] });
    await expect(turn().ask(mail, never)).resolves.toBe(false);
    expect(cards()).toHaveLength(40);
  });
  it('tells the conversation about a refusal without letting the agent go on', async () => {
    const { confirm, cards, answer, decided } = fixture();
    await confirm({ title: 'Отправить письмо', items: ['Кому: Вера'] });
    const shown = await card(cards);
    expect(() => answer(shown, 'look')).toThrow();
    answer(shown, 'reject');
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, 'Человек отклонил: «Отправить письмо». Не делай этого.', false);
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
    expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.stringContaining('больше не действует'), false);
    await confirm({ title: 'Удалить', items: ['Письмо'] });
    access.reset();
    expect(cards()).toEqual([]);
    expect(db.computer.recover()).toBe(0);
    expect(decided).toHaveBeenCalledTimes(1);
  });
});
