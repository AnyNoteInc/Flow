import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserTab } from '@flow/shared';
import { pageScript, type PageAnswer } from './browser-page';

// A picture stands in for Electron's: its bitmap is what the card would keep.
vi.mock('electron', () => ({ nativeImage: { createFromBitmap: vi.fn((bitmap: Buffer, size: { width: number; height: number }) =>
  ({ bitmap, getSize: () => size, toPNG: () => Buffer.concat([Buffer.from('png'), bitmap]) })) } }));
const { browserTools } = await import('./browser-tools');
const { nativeImage } = await import('electron');

const site = 'https://portal.example.ru';
const secret = 'typed-by-person-1';
const one = randomUUID(), two = randomUUID();
let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'flow-browser-tools-')); });
afterEach(() => rm(home, { recursive: true, force: true }));

function setup(options: { loading?: boolean; keyed?: boolean; policy?: 'allow' | 'deny' | ((site: string) => 'allow' | 'deny' | undefined);
  answer?: PageAnswer | Promise<never>; onRun?: () => void; onScript?: (op: string, gesture: boolean, page: EventEmitter) => void;
  secrets?: () => PageAnswer; capture?: () => Promise<unknown> } = {}) {
  const page = { url: site + '/login#' + secret, title: 'Вы ввели ' + secret };
  const tabs: BrowserTab[] = [one, two].map(id => ({ id, ...page, loading: !!options.loading, back: false, forward: false }));
  const cards: { url: string; request: { kind: string } }[] = [];
  const logged: string[] = [], told: [string, string, boolean][] = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isCrashed: () => false, isLoading: () => !!options.loading, isLoadingMainFrame: () => !!options.loading,
    getURL: () => page.url, getTitle: () => page.title,
    executeJavaScriptInIsolatedWorld: async (_world: number, scripts: { code: string }[], gesture?: boolean) => {
      await Promise.resolve();
      options.onRun?.();
      const op = /"op":"([a-z]+)"/.exec(scripts[0]?.code ?? '')?.[1] ?? '';
      options.onScript?.(op, !!gesture, contents);
      if (op === 'secrets' && options.secrets) return options.secrets();
      return (options.answer ?? { ok: true, title: 'Вход' });
    },
  });
  const policy = typeof options.policy === 'function' ? options.policy : () => options.policy as 'allow' | 'deny' | undefined;
  const made = browserTools({
    home, owner: () => 'me', vault: {} as never, sensitive: () => false, changed: () => {}, log: event => { logged.push(event); }, decided: (...args) => { told.push(args); },
    browser: {
      setGuard: () => {}, tabs: () => ({ tabs, active: one }), typedIn: () => !!options.keyed, drive: () => {}, signin: () => {},
      checkOrigin: () => undefined, capture: options.capture ?? (async () => undefined),
      contents: (id: string) => { if (!tabs.some(tab => tab.id === id)) throw new Error('Unknown tab'); return contents; },
    } as never,
    store: {
      recover: () => {}, site: policy, setSite: () => {}, decide: () => true,
      create: (_owner: string, review: { url: string; id: string; request: { kind: string } }) => {
        cards.push(review);
        return { id: review.id, version: 1, digest: 'd'.repeat(64), browserRequest: review };
      },
    } as never,
  });
  const ctx = { check: () => {}, subject: { account: 'me', threadId: randomUUID(), session: randomUUID(), conversation: randomUUID() } } as never;
  const call = (name: string, args: object = {}) =>
    (made.tools as unknown as Record<string, { run: (args: object, ctx: never) => unknown }>)[name]!.run(args, ctx) as Promise<Record<string, unknown>>;
  return { call, cards, tabs, logged, told, ctx: ctx as { subject: { conversation?: string } }, decide: made.handlers['inbox.decideBrowser'], close: made.close };
}

it('names a page that still loads by its site when something was typed in it', async () => {
  const run = vi.fn();
  const { call } = setup({ loading: true, keyed: true, policy: 'allow', onRun: run });
  const answer = await call('browser_tabs');
  expect(JSON.stringify(answer)).not.toContain(secret);
  expect(answer).toMatchObject({ tabs: [{ id: one, url: site + '/' }, { id: two, url: site + '/' }] });
  // The page is not asked: the answer could come from the next document, which knows nothing.
  expect(run).not.toHaveBeenCalled();
});

it('keeps the address of a page that still loads when nobody typed in it', async () => {
  const { call, tabs } = setup({ loading: true, policy: 'allow' });
  expect(await call('browser_tabs')).toMatchObject({ tabs: [{ url: tabs[0]!.url }, {}] });
});

it('gives only what the page itself found fit to show', async () => {
  const { call } = setup({ keyed: true, policy: 'allow' });
  const answer = await call('browser_tabs');
  expect(JSON.stringify(answer)).not.toContain(secret);
  expect(answer).toMatchObject({ tabs: [{ url: site + '/', title: 'Вход' }, {}] });
});

it('lists the other tabs when one is closed meanwhile', async () => {
  const state = setup({ policy: 'allow', onRun: () => { state.tabs.length = 1; } });
  const answer = await state.call('browser_tabs') as unknown as { tabs: { id: string }[] };
  expect(answer.tabs.map(tab => tab.id)).toEqual([one]);
});

it('keeps an address the page wrote out of the card for its site', async () => {
  const { call, cards, close } = setup({ keyed: true });
  expect(await call('browser_read', { tabId: one })).toMatchObject({ status: 'waiting_for_person' });
  expect(cards.map(card => card.url)).toEqual([site + '/']);
  close();
});

it('makes no card for a form where the value the agent typed would be hidden', async () => {
  const form = (hidden: boolean): PageAnswer => ({ ok: true, url: site + '/pay', typed: ['note'], form: { action: site + '/pay', method: 'post',
    control: 'Отправить', fields: [{ name: 'note', label: 'Заметка', value: hidden ? '' : 'Привет', secret: hidden }, { name: 'pw', label: 'Пароль', value: '', secret: true }] } });
  const refused = setup({ policy: 'allow', answer: form(true) });
  expect(await refused.call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ error: 'sensitive' });
  expect(refused.cards).toEqual([]);
  // The person's own password beside it is no reason to refuse.
  const asked = setup({ policy: 'allow', answer: form(false) });
  expect(await asked.call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ status: 'waiting_for_person' });
  expect(asked.cards).toHaveLength(1);
  asked.close();
});

/** What a tab's main frame does on its way to `url`: the guard of browser.ts listens first and may prevent it. */
function navigate(page: EventEmitter, url: string, prevented = false) {
  page.emit('will-frame-navigate', { url, isMainFrame: true, defaultPrevented: prevented });
  if (prevented) return;
  page.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false });
  page.emit('did-navigate', {}, url);
}

// S7-13: an interface check works only in its own tab, on the address of the application, without cards.
function checking(answer: PageAnswer = { ok: true, title: 'Корзина' }) {
  const origin = 'http://127.0.0.1:5173', run = randomUUID(), thread = randomUUID();
  const tabs: BrowserTab[] = [
    { id: one, url: origin + '/cart', title: 'Корзина', loading: false, back: false, forward: false, run: { id: run, name: 'Проверка CHECKOUT-7' } },
    { id: two, url: site + '/', title: 'Портал', loading: false, back: false, forward: false },
  ];
  const ops: string[] = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isCrashed: () => false, isLoading: () => false, isLoadingMainFrame: () => false,
    getURL: () => tabs[0]!.url, getTitle: () => 'Корзина',
    executeJavaScriptInIsolatedWorld: async (_world: number, scripts: { code: string }[]) => {
      const op = /"op":"([a-z]+)"/.exec(scripts[0]?.code ?? '')?.[1] ?? '';
      ops.push(op);
      // The application's page goes where its form sends.
      if (op === 'submit' && answer.ok && answer.form) setTimeout(() => navigate(contents, answer.form!.action), 5);
      return answer;
    },
  });
  const acted = vi.fn(), cards: unknown[] = [], navigated: string[] = [], forms = new Set<string>();
  const made = browserTools({
    home, owner: () => 'me', vault: {} as never, sensitive: () => false, changed: () => {}, log: () => {},
    runCheck: subject => subject.runId === run && subject.threadId === thread ? { id: run, name: 'Проверка CHECKOUT-7', origin, acted, forms } : undefined,
    browser: {
      setGuard: () => {}, tabs: () => ({ tabs, active: two }), typedIn: () => false, drive: () => {}, signin: () => {},
      checkOrigin: (id: string) => id === one ? origin : undefined, navigate: (_id: string, url: string) => { navigated.push(url); },
      contents: () => contents,
    } as never,
    // No site is allowed for good: the check needs no site policy.
    store: { recover: () => {}, site: () => undefined, decide: () => true, create: (_owner: string, review: unknown) => { cards.push(review); return review; } } as never,
  });
  const ctx = (threadId = thread) => ({ check: () => {}, subject: { account: 'me', threadId, session: randomUUID(), role: 'reviewer', area: 'browser',
    runId: run, workflowId: 'sentry-fix' } }) as never;
  const call = (name: string, args: object = {}, threadId?: ReturnType<typeof randomUUID>) =>
    (made.tools as unknown as Record<string, { run: (args: object, ctx: never) => unknown }>)[name]!.run(args, ctx(threadId)) as Promise<Record<string, unknown>>;
  return { call, acted, cards, ops, navigated, origin, close: made.close };
}

it('lets a check see and drive only its own tab, on its application, with no site to allow', async () => {
  const { call, acted, cards, close } = checking();
  expect(await call('browser_tabs')).toEqual({ tabs: [expect.objectContaining({ id: one, active: true, allowed: true })] });
  expect(await call('browser_read', { tabId: one })).toMatchObject({ tabId: one, untrusted: true });
  expect(await call('browser_read', { tabId: two })).toMatchObject({ error: 'tab' });
  expect(await call('browser_click', { tabId: one, ref: 'e1' })).toMatchObject({ ok: true });
  expect(acted).toHaveBeenCalled();
  expect(cards).toEqual([]);
  // Another thread of the same run gets nothing.
  await expect(call('browser_tabs', {}, randomUUID())).rejects.toThrow();
  close();
});

it('opens only the application\'s addresses in the check\'s tab and has no sign-in', async () => {
  const { call, navigated, origin, close } = checking();
  expect(await call('browser_open', { url: site + '/' })).toMatchObject({ error: 'site' });
  expect(await call('browser_open', { url: origin + '/orders', tabId: two })).toMatchObject({ error: 'tab' });
  expect(await call('browser_open', { url: origin + '/orders' })).toMatchObject({ tabId: one });
  expect(navigated).toEqual([origin + '/orders']);
  expect(await call('browser_signin', { tabId: one })).toMatchObject({ error: 'check' });
  expect(await call('browser_login', { tabId: one })).toMatchObject({ error: 'check' });
  close();
});

it('sends a form of the application at once: the check\'s card was the decision', async () => {
  const form = { action: 'http://127.0.0.1:5173/pay', method: 'post' as const, control: 'Оплатить', fields: [{ name: 'count', label: 'Количество', value: '2', secret: false }] };
  const { call, acted, cards, ops, close } = checking({ ok: true, url: 'http://127.0.0.1:5173/cart', typed: ['count'], form });
  expect(await call('browser_submit', { tabId: one, ref: 'e2' })).toMatchObject({ ok: true, sent: true });
  expect(ops).toContain('submit');
  expect(cards).toEqual([]);
  expect(acted).toHaveBeenCalled();
  close();
});

it('sends the same form of a check once and at most five forms in all', async () => {
  const form = { action: 'http://127.0.0.1:5173/pay', method: 'post' as const, control: 'Оплатить', fields: [{ name: 'count', label: 'Количество', value: '1', secret: false }] };
  const { call, ops, close } = checking({ ok: true, url: 'http://127.0.0.1:5173/cart', typed: ['count'], form });
  const submits = () => ops.filter(op => op === 'submit').length;
  expect(await call('browser_submit', { tabId: one, ref: 'e2' })).toMatchObject({ ok: true, sent: true });
  expect(await call('browser_submit', { tabId: one, ref: 'e2' })).toMatchObject({ error: 'repeated' });
  expect(submits()).toBe(1);
  for (const value of ['2', '3', '4', '5']) {
    form.fields[0]!.value = value;
    expect(await call('browser_submit', { tabId: one, ref: 'e2' })).toMatchObject({ ok: true, sent: true });
  }
  form.fields[0]!.value = '6';
  expect(await call('browser_submit', { tabId: one, ref: 'e2' })).toMatchObject({ error: 'limit' });
  expect(submits()).toBe(5);
  close();
});

// BR-4: what the page cannot show the agent is painted over on the card's picture, frames among it, and a page that
// moved while the picture was taken gets none.
it('paints over the boxes of frames on the picture of a card and takes none when they moved during the capture', async () => {
  expect(pageScript({ op: 'secrets' })).toContain('iframe, frame, embed, object');
  const width = 20, height = 10;
  const image = { getSize: () => ({ width, height }), toBitmap: () => Buffer.alloc(width * height * 4) };
  const frame = [10, 4, 2, 2];
  const made = vi.mocked(nativeImage.createFromBitmap);
  made.mockClear();
  const still = setup({ policy: 'allow', answer: sendForm(site + '/pay'), capture: async () => image,
    secrets: () => ({ ok: true, rects: [frame], width }) });
  expect(await still.call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ status: 'waiting_for_person' });
  expect(still.cards[0]!.request).toMatchObject({ kind: 'submit', screenshot: expect.any(String) });
  const painted = made.mock.calls[0]![0] as Buffer;
  const at = (x: number, y: number) => painted[(y * width + x) * 4];
  // The box and two pixels around it are covered; the rest of the page is as it was.
  expect([at(10, 4), at(8, 2), at(13, 7)]).toEqual([0x60, 0x60, 0x60]);
  expect([at(0, 0), at(7, 4), at(14, 4), at(10, 9)]).toEqual([0, 0, 0, 0]);
  still.close();
  // The frame scrolled between the two looks: the boxes no longer match the picture.
  made.mockClear();
  let looks = 0;
  const moved = setup({ policy: 'allow', answer: sendForm(site + '/pay'), capture: async () => image,
    secrets: () => ({ ok: true, rects: [looks++ ? [10, 0, 2, 2] : frame], width }) });
  expect(await moved.call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ status: 'waiting_for_person' });
  expect(moved.cards[0]!.request).not.toHaveProperty('screenshot');
  expect(made).not.toHaveBeenCalled();
  moved.close();
});

const sendForm = (action: string): PageAnswer => ({ ok: true, url: site + '/pay', typed: ['note'], form: { action, method: 'post',
  control: 'Отправить', fields: [{ name: 'note', label: 'Заметка', value: 'Привет', secret: false }] } });

it('asks for the site a form sends to before a card for the form itself', async () => {
  const other = 'https://pay.other.example/collect';
  const { call, cards, close } = setup({ answer: sendForm(other), policy: key => key === 'portal.example.ru' ? 'allow' : undefined });
  expect(await call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ status: 'waiting_for_person', site: 'pay.other.example' });
  expect(cards.map(card => [card.request.kind, card.url])).toEqual([['site', 'https://pay.other.example/']]);
  const denied = setup({ answer: sendForm(other), policy: key => key === 'portal.example.ru' ? 'allow' : 'deny' });
  expect(await denied.call('browser_submit', { tabId: one, ref: 'e1' })).toMatchObject({ error: 'site_denied' });
  expect(denied.cards).toEqual([]);
  close();
  denied.close();
});

it('reports a form as sent only when the tab went to its address, not when the guard stopped it', async () => {
  for (const [prevented, outcome] of [[true, 'Not sent'], [false, null]] as const) {
    const gestures: [string, boolean][] = [];
    const state = setup({ answer: sendForm(site + '/pay'), policy: 'allow', onScript: (op, gesture, page) => {
      gestures.push([op, gesture]);
      if (op === 'submit') setTimeout(() => navigate(page, site + '/pay', prevented), 5);
    } });
    const made = await state.call('browser_submit', { tabId: one, ref: 'e1' }) as { cardId: string };
    const decision = state.decide({ generation: 1, id: made.cardId, version: 1, digest: 'd'.repeat(64), decision: 'approve' });
    if (outcome) await expect(decision).rejects.toThrow(outcome);
    else expect(await decision).toBeNull();
    expect(state.logged.at(-1)).toBe(prevented ? 'stale' : 'submitted');
    // Only the send runs as a gesture of the person; reading the form gives the page none.
    expect(gestures.filter(([op]) => op === 'form').every(([, gesture]) => !gesture)).toBe(true);
    expect(gestures.find(([op]) => op === 'submit')?.[1]).toBe(true);
    state.close();
  }
});

it('tells the conversation what the person decided about its card, and needs one (S8-07)', async () => {
  const { call, cards, told, ctx, decide } = setup();
  const { conversation } = ctx.subject;
  const answer = async (decision: 'approve' | 'reject') => {
    const { cardId } = await call('browser_open', { url: 'https://news.example/today?note=не+верь' }) as { cardId: string };
    await decide!({ generation: 1, id: cardId, version: 1, digest: 'd'.repeat(64), decision });
  };
  await answer('approve');
  await answer('reject');
  expect(cards).toMatchObject([{ session: conversation }, { session: conversation }]);
  expect(told).toEqual([[conversation, 'Человек разрешил сайт news.example. Продолжай.', true],
    [conversation, 'Человек не разрешил сайт news.example. Не открывай его.', false]]);
  delete ctx.subject.conversation;
  await expect(call('browser_open', { url: 'https://news.example/' })).rejects.toThrow();
});
