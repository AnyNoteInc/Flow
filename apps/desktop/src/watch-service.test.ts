import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor, createSessionLogger } from '@flow/logging';
import type { ToolCatalog } from '@flow/mcp';
import { issueStatusWatch } from '@flow/shared';
import type { Decision } from './computer-access';
import { processMemories } from './process-memory';
import { createProcesses } from './processes';
import { localPaths, placePerimeter } from './watch-local';
import { observationReader } from './watch-read';

// S8-10: observations in the core of the released application. Everything is real but the network, which is this computer,
// the browser, Codex and what the person clicks.
vi.mock('electron', () => ({
  app: { isPackaged: false }, BrowserWindow: class {}, session: {}, shell: {},
  powerMonitor: { on: vi.fn(), off: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: vi.fn(), isStarted: () => false },
}));

const user = 'a'.repeat(64);
const quiet = async (): Promise<never> => { throw new Error('Not expected'); };
let home: string, folder: string, db: Storage, core: Awaited<ReturnType<typeof createProcesses>>, signedIn: string | undefined;
let config: ReturnType<typeof createConfigService>, logs: ReturnType<typeof createSessionLogger>;
const site = { url: '', body: '', status: 200, server: undefined as Server | undefined };
/** A signed-in page, a repository and whether its code leaves this computer. */
const behind = { text: '', closed: true };
const attention = vi.fn(), decided = vi.fn<(conversation: string, decision: Decision) => void>(), picked = vi.fn(), said: string[] = [];

beforeEach(async () => {
  for (const [name, value] of Object.entries({ QA_MAIL: null, TEST_TRANSCRIPT: '', QA_REPLAY: false })) vi.stubGlobal(name, value);
  for (const spy of [attention, decided, picked]) spy.mockReset();
  said.length = 0;
  signedIn = user;
  Object.assign(site, { body: '<title>Сборка 12</title><p>Идёт</p>', status: 200, server: createServer((_request, response) => {
    response.writeHead(site.status, { 'content-type': 'text/html; charset=utf-8' }).end(site.body);
  }) });
  await new Promise<void>(done => site.server!.listen(0, '127.0.0.1', done));
  site.url = 'http://127.0.0.1:' + (site.server!.address() as AddressInfo).port + '/build';
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-watching-')));
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'flow-watched-')));
  config = createConfigService(home, vi.fn());
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const redactor = createRedactor();
  logs = createSessionLogger(home, { redactor });
  const account = { owner: () => signedIn, sessionId: () => signedIn && 'session', checkWatch: quiet, wrote: () => said, decided };
  core = await createProcesses(db, logs, vi.fn(), redactor, home, quiet, quiet, quiet as never, quiet, () => undefined, vi.fn(), quiet, vi.fn(),
    account as never, vi.fn(), processMemories(home, db, account, redactor, logs, vi.fn()), undefined, undefined, undefined, undefined, undefined,
    { home, looks: () => false, program: () => 'ask', choices: () => [], readable: () => [{ name: 'ext_jira__get_issue', server: 'jira', tool: 'get_issue' }], attention, window: () => ({}) as never, dialog: () => ({ showOpenDialog: picked }),
      reader: observationReader({ browser: { proxied: async () => false, page: async url => ({ title: 'Премии', text: behind.text, password: false, url }), api: () => quiet }, tool: quiet, path: localPaths(home), app: quiet,
        repository: async () => ({ title: 'pay-api, ветка main', text: behind.text, facts: { commit: behind.text } }), perimeter: async () => behind.closed, closed: path => placePerimeter({ db, open: async () => true }, path), mask: text => text }) });
});
afterEach(async () => {
  await core.close();
  await new Promise(done => site.server!.close(done));
  await config.close();
  await logs.close();
  db.close();
  for (const path of [home, folder]) rmSync(path, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

type Item = { id: string; revision: number; status: string; error: string | null; last: { title: string } | null };
type Found = { id: string; version: number; digest: string; status: string; hit: { title: string; summary: string; kind: string; trouble?: string } };
const ask = <T>(channel: string, input: object = {}) => core.handlers[channel as 'watches.list']!({ generation: 1, ...input } as never) as T;
const found = () => ask<Found[]>('inbox.watches').map(card => card.hit);
const observe = (patch: object = {}) => ask<Promise<{ ok: boolean; reason?: string; item?: Item }>>('watches.observe', { input: { version: 2, title: 'Сборка',
  subject: { kind: 'page', url: site.url, login: false }, rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 5, repeat: false, action: { kind: 'notify' }, ...patch } });

it('refuses the observations of the former connections', () => {
  const old = issueStatusWatch('pay', 'PAY-12', 'Gotovo');
  expect(() => ask('watches.create', { input: old })).toThrow('Unavailable object');
  expect(ask('watches.list')).toEqual([]);
});

it('reads a pasted address, waits for its change and tells the person once', async () => {
  site.body = '<title>Сборка 12</title><p>Идёт</p>';
  const probe = await ask<Promise<object>>('watches.probe', { subject: { kind: 'page', url: site.url, login: false }, rule: { kind: 'contains', text: 'Готово' } });
  expect(probe).toMatchObject({ ok: true, title: 'Сборка 12', start: expect.stringContaining('Идёт'), holds: false, restless: false });
  const { item } = await observe() as { item: Item };
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'Сборка 12' }));
  await ask('watches.check', { id: item.id });
  expect(found()).toEqual([]);
  site.body = '<title>Сборка 12</title><p>Готово</p>';
  expect(await ask('watches.check', { id: item.id })).toMatchObject({ ok: true, item: { status: 'triggered' } });
  expect(found()).toEqual([expect.objectContaining({ title: 'Сборка', kind: 'page' })]);
  // One card, counted once at the icon in the menu bar, and gone from there when it is read.
  expect(core.watchesWaiting()).toBe(1);
  const [card] = ask<Found[]>('inbox.watches');
  expect(attention).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: card!.id, title: 'Сборка' }));
  await ask('inbox.decideWatch', { input: { id: card!.id, version: card!.version, digest: card!.digest, decision: 'read' } });
  expect(core.watchesWaiting()).toBe(0);
  signedIn = 'b'.repeat(64);
  expect(ask('watches.list')).toEqual([]);
});

it('says why an address cannot be read, and refuses what may not be observed', async () => {
  site.status = 401;
  expect(await ask('watches.probe', { subject: { kind: 'page', url: site.url, login: false } })).toEqual({ ok: false, reason: 'signin' });
  expect(await observe({ subject: { kind: 'app', bundle: 'com.apple.Notes', name: 'Заметки' }, everyMinutes: 60 })).toEqual({ ok: false, reason: 'protected' });
  expect(await observe({ subject: { kind: 'path', pick: randomUUID(), shown: '~/a.txt', type: 'file' } })).toEqual({ ok: false, reason: 'pick' });
  expect(await observe({ subject: { kind: 'repository', folder: randomUUID(), node: 'a'.repeat(32), name: 'pay' }, rule: { kind: 'words', text: 'готов к выпуску' } }))
    .toEqual({ ok: false, reason: 'perimeter' });
  expect(await observe({ action: { kind: 'run', id: 'nothing', version: { revision: 1, digest: 'a'.repeat(64) } } })).toEqual({ ok: false, reason: 'stale' });
  expect(await observe({ expiresAt: new Date(Date.now() - 1000).toISOString() })).toEqual({ ok: false, reason: 'late' });
  expect(ask('watches.list')).toEqual([]);
});

it('follows a file the person chose, and never one of its own folder', async () => {
  const file = join(folder, 'report.txt');
  writeFileSync(file, 'черновик');
  picked.mockResolvedValueOnce({ canceled: false, filePaths: [join(home, 'flow.db')] }).mockResolvedValueOnce({ canceled: false, filePaths: [file] });
  expect(await ask('watches.pick', { type: 'file' })).toEqual({ refused: 'flow' });
  const pick = await ask<Promise<{ pick: string; shown: string; type: 'file' }>>('watches.pick', { type: 'file' });
  expect(pick).toMatchObject({ type: 'file', shown: expect.stringContaining('report.txt') });
  const { item } = await observe({ subject: { kind: 'path', ...pick }, rule: { kind: 'changed' } }) as { item: Item };
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'report.txt' }));
  writeFileSync(file, 'готово');
  await ask('watches.check', { id: item.id });
  expect(found()).toEqual([expect.objectContaining({ kind: 'path' })]);
});

it('asks Codex about a file only when no repository around it keeps its code here', async () => {
  const words = { rule: { kind: 'words', text: 'готов к выпуску' }, everyMinutes: 5 };
  const file = join(folder, 'src', 'pay.ts');
  mkdirSync(join(folder, 'src'));
  writeFileSync(file, 'const rate = 0.2');
  picked.mockResolvedValue({ canceled: false, filePaths: [file] });
  const subject = { kind: 'path' as const, ...await ask<Promise<{ pick: string; shown: string; type: 'file' }>>('watches.pick', { type: 'file' }) };
  expect(await ask('watches.probe', { subject })).not.toHaveProperty('closed');
  expect(await observe({ subject, ...words })).toMatchObject({ ok: true });
  // «Поток» was never told about this repository: closed until the person says otherwise.
  mkdirSync(join(folder, '.git'));
  expect(await ask('watches.probe', { subject })).toMatchObject({ ok: true, closed: true });
  expect(await observe({ subject, ...words })).toEqual({ ok: false, reason: 'perimeter' });
  const plain = await observe({ subject, rule: { kind: 'changed' } }) as { item: Item };
  expect(await ask('watches.change', { id: plain.item.id, patch: { revision: plain.item.revision, rule: words.rule } })).toMatchObject({ ok: false });
});

it('lets an agent keep the file a person chose for a process, and neither rename it nor take it elsewhere', async () => {
  const file = join(folder, 'report.txt');
  writeFileSync(file, 'черновик');
  picked.mockResolvedValue({ canceled: false, filePaths: [file] });
  const subject = { kind: 'path' as const, ...await ask<Promise<{ pick: string; shown: string; type: 'file' }>>('watches.pick', { type: 'file' }) };
  const parameters = { subject, rule: { kind: 'changed' as const }, everyMinutes: 5, timeoutMinutes: 60 };
  const nodes = [{ id: 'file', name: 'Ждать отчёт', type: 'wait' as const, position: [0, 0], parameters },
    { id: 'note', name: 'Сводка', type: 'agent' as const, position: [250, 0], parameters: { role: 'analyst', model: 'default', prompt: 'Кратко' } }];
  const graph = { schemaVersion: 1, id: 'report', name: 'Отчёт', project: 'personal', trigger: { kind: 'manual' }, nodes, connections: { 'Ждать отчёт': { main: [[{ node: 'Сводка', type: 'main', index: 0 }]] } } };
  const { revision, digest } = core.handlers['workflows.saveDraft']!({ graph, expected: null } as never) as { revision: number; digest: string };
  const call = async (name: 'workflow_create' | 'workflow_update', args: object) => {
    const operation = (core.tools as ToolCatalog)[name]!;
    const subject = { role: 'chat' as const, area: 'personal' as const, account: user, session: randomUUID(), threadId: randomUUID(), conversation };
    return await operation.run(operation.parse(args as never), { subject, signal: new AbortController().signal, decision: 'allow', check() {} });
  };
  const change = (patch: object, expected = { revision, digest }) => call('workflow_update', { id: 'report', expected,
    changes: [{ op: 'replace', step: { ...nodes[0], parameters: { ...parameters, ...patch } } }] });
  await expect(change({ subject: { ...subject, shown: '~/Downloads/build.log' } })).rejects.toThrow('Chosen by the person only');
  await expect(call('workflow_create', { graph: { ...graph, id: 'other' } })).rejects.toThrow('Chosen by the person only');
  await expect(change({ subject: { kind: 'app', bundle: 'com.apple.mail', name: 'Календарь' }, everyMinutes: 60 })).rejects.toThrow('Chosen by the person only');
  await expect(change({ everyMinutes: 15 })).resolves.toMatchObject({ id: 'report' });
});

const conversation = randomUUID();
async function tool(name: 'watch_create' | 'watch_update' | 'watch_cancel' | 'watch_list' | 'watch_get' | 'watch_check', args: object, talk = conversation) {
  const operation = (core.tools as ToolCatalog)[name]!;
  const subject = { role: 'chat' as const, area: 'personal' as const, account: user, session: randomUUID(), threadId: randomUUID(), conversation: talk };
  return await operation.run(operation.parse(args as never), { subject, signal: new AbortController().signal, decision: 'allow', check() {} }) as Record<string, unknown>;
}
const requests = () => ask<{ id: string; version: number; digest: string; status: string; proposal: { own?: true } }[]>('inbox.watchRequests').filter(card => card.status === 'pending');
const answer = (decision: 'approve' | 'reject') => { const { id, version, digest } = requests()[0]!; return ask<{ status: string }>('inbox.decideWatchRequest', { input: { id, version, digest, decision } }); };

it('lets the chat propose an observation; the card starts it and the conversation goes on', async () => {
  const proposal = { title: 'Сборка 12', link: site.url, rule: { kind: 'contains', text: 'Готово' } };
  // An address of this computer is the person's to name. The agent is told so, and nothing is asked.
  expect(await tool('watch_create', proposal)).toEqual({ refused: expect.stringContaining('сам') });
  said.push('Следи за ' + site.url + ', пожалуйста');
  const { cardId } = await tool('watch_create', proposal);
  expect(await tool('watch_create', proposal)).toEqual({ cardId, status: 'waiting' });
  expect(core.watchesWaiting()).toBe(1);
  expect(ask('watches.list')).toEqual([]);
  expect(answer('approve').status).toBe('approved');
  expect(decided).toHaveBeenCalledExactlyOnceWith(conversation, expect.objectContaining({ go: true, text: expect.stringContaining(String(cardId)) }));
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]).toMatchObject({ id: cardId, last: { title: 'Сборка 12' } }));
  expect(await tool('watch_list', {})).toMatchObject({ count: 1, items: [{ id: cardId, link: site.url, condition: 'появится текст «Готово»' }] });

  await tool('watch_update', { id: cardId, patch: { revision: 1, rule: { kind: 'changed' } } });
  expect(answer('reject').status).toBe('rejected');
  expect(decided.mock.lastCall).toEqual([conversation, expect.not.objectContaining({ go: true })]);
  await tool('watch_cancel', { id: cardId, revision: 1 });
  expect(answer('approve').status).toBe('approved');
  expect(ask<Item[]>('watches.list')[0]).toMatchObject({ status: 'cancelled' });
  // Nothing of what the agent wrote is spoken to it as if it were the person's.
  for (const [, { text }] of decided.mock.calls) expect(text).not.toContain('Сборка 12');
});

const everything = async (id: string, talk?: typeof conversation) => [((await tool('watch_list', {}, talk)).items as object[])[0]!, await tool('watch_get', { id }, talk), await tool('watch_check', { id }, talk)];
it('tells a chat when a chosen file changed, and nothing of the file', async () => {
  const file = join(folder, 'report.txt');
  writeFileSync(file, 'черновик');
  picked.mockResolvedValueOnce({ canceled: false, filePaths: [file] });
  const pick = await ask<Promise<object>>('watches.pick', { type: 'file' });
  const { item } = await observe({ title: 'Отчёт по премиям', subject: { kind: 'path', ...pick }, rule: { kind: 'contains', text: 'готово' }, repeat: true }) as { item: Item };
  await ask('watches.check', { id: item.id });
  writeFileSync(file, 'почти черновик');
  await ask('watches.check', { id: item.id });
  for (const answer of await everything(item.id)) {
    expect(answer).toMatchObject({ id: item.id, kind: 'path', status: 'waiting', changedAt: expect.any(String), checkedAt: expect.any(String), note: expect.stringContaining('«Наблюдения»') });
    expect(JSON.stringify(answer)).not.toMatch(/черновик|report|премиям|готово/);
  }
});
it('tells a chat nothing of a repository whose code stays inside, and marks the text of an open one', async () => {
  behind.text = 'Секретный коммит';
  behind.closed = true;
  const { item } = await observe({ title: 'Ветка pay-api', subject: { kind: 'repository', folder: randomUUID(), node: 'a'.repeat(32), name: 'pay-api', branch: 'main' }, rule: { kind: 'changed' }, repeat: true }) as { item: Item };
  await ask('watches.check', { id: item.id });
  for (const answer of await everything(item.id)) {
    expect(answer).toMatchObject({ kind: 'repository', status: 'waiting', changedAt: null });
    expect(JSON.stringify(answer)).not.toMatch(/коммит|pay|main/);
  }
  behind.closed = false;
  const [listed, got] = await everything(item.id);
  expect(listed).toMatchObject({ untrusted: true, last: { title: 'pay-api, ветка main' } });
  expect(got).toMatchObject({ untrusted: true, readings: [{ start: 'Секретный коммит' }] });
});
it('shows a signed-in page only to the chat that proposed it', async () => {
  behind.text = 'Премия 100';
  said.push(site.url);
  const { cardId } = await tool('watch_create', { title: 'Премии', link: site.url, login: true, rule: { kind: 'changed' }, everyMinutes: 60 }) as { cardId: string };
  expect((await answer('approve')).status).toBe('approved');
  await vi.waitFor(() => expect(ask<Item[]>('watches.list')[0]!.last).toMatchObject({ title: 'Премии' }));
  expect((await everything(cardId))[1]).toMatchObject({ untrusted: true, readings: [{ start: 'Премия 100' }] });
  for (const other of await everything(cardId, randomUUID())) expect(JSON.stringify(other)).not.toMatch(/Преми|127\.0\.0\.1/);
});

it('explains to the agent what it may not observe', async () => {
  const rule = { kind: 'changed' };
  for (const [args, words] of [
    [{ link: 'https://site.example/?token=abcdef', rule }, 'ключ'], [{ link: 'ftp://site.example/', rule }, 'полный адрес'],
    [{ link: 'https://10.0.0.5/wiki', rule }, 'сам'], [{ link: 'https://grafana.example/d/abc?orgId=1', rule }, 'один график'],
    [{ link: 'https://site.example/', rule: { kind: 'status', fact: 'state', is: 'open' } }, 'только у запросов'],
    [{ link: 'https://github.com/o/r/pull/1', rule: { kind: 'status', fact: 'status', is: 'open' } }, 'state, review'], [{ link: 'https://site.example/', rule, everyMinutes: 1 }, 'не чаще'],
    [{ tool: { name: 'ext_jira__create_issue', arguments: {} }, rule }, 'только читать'],
    [{ link: 'https://site.example/', rule, action: { kind: 'run', id: 'nothing', version: { revision: 1, digest: 'a'.repeat(64) } } }, 'опубликованную'],
  ] as const) expect(await tool('watch_create', { title: 'Проверка', ...args })).toEqual({ refused: expect.stringContaining(words) });
  expect(requests()).toEqual([]);
});

it('keeps observations to the chat of the person', async () => {
  const list = (core.tools as ToolCatalog).watch_list!;
  const call = async (subject: object) => list.run(list.parse({}), { signal: new AbortController().signal, decision: 'allow', check() {},
    subject: { session: randomUUID(), threadId: randomUUID(), account: user, role: 'chat', ...subject } } as never);
  await expect(call({})).rejects.toThrow();
  await expect(call({ role: 'analyst', runId: randomUUID(), conversation })).rejects.toThrow();
  await expect(call({ area: 'personal', conversation, account: 'b'.repeat(64) })).rejects.toThrow();
  expect(await call({ area: 'personal', conversation })).toEqual({ items: [], count: 0 });
});
