import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserTab } from '@flow/shared';
import type { PageAnswer } from './browser-page';

vi.mock('electron', () => ({ nativeImage: {} }));
const { browserTools } = await import('./browser-tools');

const site = 'https://portal.example.ru';
const secret = 'typed-by-person-1';
const one = randomUUID(), two = randomUUID();
let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'flow-browser-tools-')); });
afterEach(() => rm(home, { recursive: true, force: true }));

function setup(options: { loading?: boolean; keyed?: boolean; policy?: 'allow' | 'deny'; answer?: PageAnswer | Promise<never>; onRun?: () => void } = {}) {
  const page = { url: site + '/login#' + secret, title: 'Вы ввели ' + secret };
  const tabs: BrowserTab[] = [one, two].map(id => ({ id, ...page, loading: !!options.loading, back: false, forward: false }));
  const cards: { url: string }[] = [];
  const contents = {
    isDestroyed: () => false, isCrashed: () => false, isLoading: () => !!options.loading, isLoadingMainFrame: () => !!options.loading,
    getURL: () => page.url, getTitle: () => page.title,
    executeJavaScriptInIsolatedWorld: async () => { await Promise.resolve(); options.onRun?.(); return (options.answer ?? { ok: true, title: 'Вход' }); },
  };
  const made = browserTools({
    home, owner: () => 'me', vault: {} as never, sensitive: () => false, changed: () => {}, log: () => {},
    browser: {
      setGuard: () => {}, tabs: () => ({ tabs, active: one }), typedIn: () => !!options.keyed, drive: () => {}, signin: () => {},
      contents: (id: string) => { if (!tabs.some(tab => tab.id === id)) throw new Error('Unknown tab'); return contents; },
    } as never,
    store: {
      recover: () => {}, site: () => options.policy, decide: () => true,
      create: (_owner: string, review: { url: string; id: string }) => { cards.push(review); return { id: review.id, browserRequest: review }; },
    } as never,
  });
  const ctx = { check: () => {}, subject: { account: 'me', threadId: randomUUID(), session: randomUUID() } } as never;
  const call = (name: string, args: object = {}) =>
    (made.tools as unknown as Record<string, { run: (args: object, ctx: never) => unknown }>)[name]!.run(args, ctx) as Promise<Record<string, unknown>>;
  return { call, cards, tabs, close: made.close };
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
