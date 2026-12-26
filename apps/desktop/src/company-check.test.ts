import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { readScreenshot } from '@flow/screen';
import { repositoryRecord } from '@flow/shared';
import { companyCheck, launchApplication } from './company-check';
import { FixUnavailable } from './company-fix';

const event = { source: 'sentry' as const, eventType: 'issue.created', key: 'sentry:7', project: 'checkout', title: 'TypeError: total is undefined',
  time: new Date().toISOString(), level: 'error' as const, issue: { type: 'issue.created' as const, externalId: '7', shortId: 'CHECKOUT-7',
    fingerprint: 'f'.repeat(64), link: 'https://sentry.corp.example/organizations/acme/issues/7/' } };
const work = { diff: 'diff --git a/total.ts b/total.ts\n+fixed' };

/** The smallest bytes the evidence store accepts as a PNG: the signature and an IHDR header. */
function png(shade: number) {
  const bytes = Buffer.alloc(33, shade);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(1280, 16);
  bytes.writeUInt32BE(800, 20);
  return bytes;
}

let home: string, db: Storage, server: Server, address: string, port: number;
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-company-check-')));
  for (const folder of ['state', 'state/runs', 'backups']) mkdirSync(join(home, folder));
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  server = createServer((_, response) => response.end('ok'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  address = 'http://127.0.0.1:' + port + '/';
  await new Promise(resolve => server.close(resolve));
});
afterEach(async () => {
  db.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
});

const owner = 'a'.repeat(64);
function setup(options: { launch?: string; setup?: string; checkout?: () => Promise<string>; silent?: boolean; frames?: (Buffer | undefined)[];
  passed?: boolean; address?: string; idle?: boolean; owner?: () => string | undefined } = {}) {
  const item = repositoryRecord.parse({ revision: 1, id: 'checkout', remote: 'https://git.corp.example/shop/checkout.git', source: 'clone', perimeter: false,
    enabled: true, defaultBranch: 'main', setup: options.setup ?? '', test: 'pnpm test', links: { sentryProject: 'checkout' },
    agents: ['developer', 'reviewer'], workflows: ['sentry-fix'],
    ...options.launch !== '' && { launch: options.launch ?? 'pnpm dev', address: options.address ?? address } });
  const frames = [...options.frames ?? [png(1), png(2)]];
  const app = { stop: vi.fn(async () => {}) };
  const window = { snapshot: vi.fn(async () => frames.shift()), close: vi.fn() };
  // The application answers on its address only after it was started.
  const launch = vi.fn(() => { if (!options.silent) server.listen(port, '127.0.0.1'); return app; });
  const checkout = vi.fn(options.checkout ?? (async () => copy));
  const opened = vi.fn(async () => window);
  // The check's thread acts in its tab through the gateway: there it is known by its run, thread and account.
  const check = vi.fn(async (task: { runId: string; threadId: string }, _signal: AbortSignal, job: { workflowId: string }) => {
    const found = subject.subject({ session: randomUUID(), threadId: task.threadId, account: owner, role: 'reviewer', area: 'browser',
      runId: task.runId, workflowId: job.workflowId });
    if (!options.idle) found?.acted();
    return { threadId: task.threadId, passed: options.passed ?? true, report: 'Итог корзины показывает 0 ₽, ошибки нет.', found };
  });
  const subject = companyCheck({ home, db, fix: { repository: () => item, checkout }, owner: options.owner ?? (() => owner),
    tab: opened, check, launch, readyTimeoutMs: 1500 });
  return { subject, app, window, launch, opened, check, checkout };
}
const copy = '/checkouts/run-check';
/** An approved card, as the person saw it. */
function approved(launch: object = {}) {
  vi.spyOn(db.inbox, 'get').mockReturnValue({ content: { kind: 'computer', threadId: 'thread', action: 'Запустить?',
    launch: { command: 'pnpm dev', address, diff: work.diff, ...launch } } } as never);
  return vi.spyOn(db.inbox, 'granted').mockReturnValue(true);
}
/** A running run: only its check's thread gets the browser tools. */
const runOf = () => {
  const { run } = db.runs.enqueue('sentry-fix', event);
  db.runs.claim(64, ['sentry-fix']);
  return db.runs.get(run.id);
};
const grant = (card: string) => ({ thread: 'thread', card, digest: 'd'.repeat(64) });

it('asks in the Inbox with the launch command, the address and the diff before anything starts', async () => {
  const { subject, launch } = setup({ setup: 'pnpm install' });
  const run = runOf();
  db.runs.begin(run.id, 'permission');
  const asked = await subject.permission!(run, new AbortController().signal, { ...work } as never);
  expect(asked).toMatchObject({ card: expect.any(String), thread: expect.any(String), digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const card = db.inbox.get(asked!.card);
  expect(card.content).toMatchObject({ kind: 'computer', threadId: asked!.thread,
    launch: { setup: 'pnpm install', command: 'pnpm dev', address, diff: work.diff } });
  expect(card.content.kind === 'computer' && card.content.action).toContain('без песочницы');
  expect(card.content.kind === 'computer' && card.content.action).toContain('во встроенном браузере');
  expect(card.content.kind === 'computer' && card.content.action).not.toContain('Computer Use');
  expect(card.content.kind === 'computer' && card.content.action).toContain('без подтверждения отправить до пяти форм приложения на 127.0.0.1:' + port);
  expect(launch).not.toHaveBeenCalled();
});

it('does not ask without a launch command or when the person turned the application access off', async () => {
  const run = runOf();
  const signal = new AbortController().signal;
  expect(await setup({ launch: '' }).subject.permission!(run, signal, work as never)).toBeUndefined();
  expect(await setup().subject.permission!(run, signal, undefined)).toBeUndefined();
  vi.spyOn(db.access, 'application').mockReturnValue(false);
  expect(await setup().subject.permission!(run, signal, work as never)).toBeUndefined();
  expect(db.inbox.list({ runId: run.id })).toEqual([]);
});

it('starts nothing when the person signed out between the approval and the check', async () => {
  const { subject, launch, opened } = setup({ owner: () => undefined });
  const run = runOf();
  approved();
  await expect(subject.verify!(run, 1, grant('card'), new AbortController().signal, 'workspace', async () => {})).rejects.toThrow('Missing reviewer');
  expect(launch).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
  expect(readdirSync(join(home, 'state')).includes('temp') ? readdirSync(join(home, 'state', 'temp')) : []).toEqual([]);
});

it('starts nothing when the person declined', async () => {
  const { subject, launch, opened } = setup();
  const run = runOf();
  approved();
  vi.spyOn(db.inbox, 'granted').mockReturnValue(false);
  const guard = vi.fn(async () => {});
  const result = await subject.verify!(run, 1, grant('card'), new AbortController().signal, 'workspace', guard);
  expect(result).toEqual({ mode: 'skipped', message: expect.stringContaining('отклонили'), screenshots: [] });
  expect(launch).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

it('starts the approved application in a checkout of the approved files, checks it and keeps both screenshots', async () => {
  // The saved commands changed after the person saw the card: what they approved is what runs.
  const { subject, launch, opened, check, app, window, checkout } = setup({ launch: 'npm start', setup: 'npm ci', address: 'http://127.0.0.1:9/' });
  const run = runOf();
  const granted = approved({ setup: 'pnpm install' });
  const guard = vi.fn(async () => {});
  const result = await subject.verify!(run, 2, grant('card'), new AbortController().signal, 'workspace', guard);
  expect(granted).toHaveBeenCalledWith(run.id, 'card', 'thread', 'd'.repeat(64));
  expect(launch).toHaveBeenCalledWith('pnpm dev', copy, expect.stringMatching(/\/state\/temp\/[a-f0-9]{8}$/));
  expect(readdirSync(join(home, 'state', 'temp'))).toEqual([]);
  expect(checkout).toHaveBeenCalledWith(run, work.diff, 'pnpm install', expect.any(AbortSignal));
  expect(opened).toHaveBeenCalledWith({ id: run.id, name: 'Проверка CHECKOUT-7' }, address, expect.any(AbortSignal));
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id, threadId: 'thread', address, model: expect.any(String),
    issue: { shortId: 'CHECKOUT-7', title: event.title } }), expect.any(AbortSignal), { workflowId: 'sentry-fix' });
  // While it ran, the check's thread had its tab and address; afterwards nothing.
  expect((await check.mock.results[0]!.value).found).toMatchObject({ id: run.id, name: 'Проверка CHECKOUT-7', origin: new URL(address).origin });
  expect(subject.subject({ session: randomUUID(), threadId: 'thread', account: owner, role: 'reviewer', area: 'browser', runId: run.id, workflowId: 'sentry-fix' })).toBeUndefined();
  expect(result.mode).toBe('passed');
  expect(result.message).toContain('ошибки нет');
  expect(result.screenshots.map(frame => frame.label)).toEqual(['До проверки', 'После проверки']);
  expect(await readScreenshot(home, run.id, 2, result.screenshots[1]!)).toMatch(/^data:image\/png;base64,/);
  expect(guard).toHaveBeenCalledTimes(2);
  expect(window.close).toHaveBeenCalledOnce();
  expect(app.stop).toHaveBeenCalledOnce();
});

it('reports a failed check and skips a check that did not change the window', async () => {
  approved();
  const signal = new AbortController().signal;
  const failed = await setup({ passed: false }).subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {});
  expect(failed.mode).toBe('failed');
  await new Promise(resolve => server.close(resolve));
  const still = setup({ frames: [png(3), png(3)] });
  const same = await still.subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {});
  expect(same).toMatchObject({ mode: 'skipped', screenshots: [] });
  expect(still.window.close).toHaveBeenCalledOnce();
  expect(still.app.stop).toHaveBeenCalledOnce();
});

it('checks in a tab the panel does not show without pictures, and skips a check that did nothing on the page', async () => {
  approved();
  const signal = new AbortController().signal;
  const hidden = await setup({ frames: [undefined, undefined] }).subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {});
  expect(hidden).toEqual({ mode: 'passed', message: expect.stringContaining('ошибки нет'), screenshots: [] });
  await new Promise(resolve => server.close(resolve));
  const idle = setup({ idle: true });
  expect(await idle.subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {}))
    .toMatchObject({ mode: 'skipped', message: expect.stringContaining('не изменилась'), screenshots: [] });
});

it('gives the browser tools only to the reviewer thread of a running check, of its account and while access is on', async () => {
  approved();
  const run = runOf();
  const base = { session: randomUUID(), threadId: 'thread', account: owner, role: 'reviewer' as const, area: 'browser' as const, runId: run.id, workflowId: 'sentry-fix' };
  const { subject, check } = setup();
  let seen: Record<string, boolean> = {};
  check.mockImplementationOnce(async task => {
    const allowed = (value: Partial<typeof base> | Record<string, unknown>) => !!subject.subject({ ...base, ...value } as never);
    seen = { own: allowed({}), thread: allowed({ threadId: randomUUID() }), account: allowed({ account: 'b'.repeat(64) }),
      role: allowed({ role: 'analyst' }), area: allowed({ area: undefined }), workflow: allowed({ workflowId: 'other' }) };
    vi.spyOn(db.access, 'application').mockReturnValueOnce(false);
    seen.access = allowed({});
    subject.subject(base)?.acted();
    return { threadId: task.threadId, passed: true, report: 'Готово.', found: undefined };
  });
  await subject.verify!(run, 1, grant('card'), new AbortController().signal, 'workspace', async () => {});
  expect(seen).toEqual({ own: true, thread: false, account: false, role: false, area: false, workflow: false, access: false });
  // A run that no longer runs takes the tools away too.
  expect(subject.subject(base)).toBeUndefined();
});

it('stops the application when it never answers on its address', async () => {
  approved();
  const { subject, app, opened } = setup({ silent: true });
  await expect(subject.verify!(runOf(), 1, grant('card'), new AbortController().signal, 'workspace', async () => {}))
    .rejects.toThrow('did not answer');
  expect(opened).not.toHaveBeenCalled();
  expect(app.stop).toHaveBeenCalledOnce();
});

it('starts nothing next to another program on the same address or after a failed setup', async () => {
  approved();
  const signal = new AbortController().signal;
  const unprepared = setup({ checkout: async () => { throw new FixUnavailable('setup'); } });
  expect(await unprepared.subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {}))
    .toMatchObject({ mode: 'skipped', message: expect.stringContaining('подготовки') });
  const changed = setup({ checkout: async () => { throw new Error('diff'); } });
  await expect(changed.subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {})).rejects.toThrow('diff');
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  const taken = setup();
  expect(await taken.subject.verify!(runOf(), 1, grant('card'), signal, 'workspace', async () => {}))
    .toMatchObject({ mode: 'skipped', message: expect.stringContaining('другая программа') });
  expect(taken.checkout).not.toHaveBeenCalled();
  for (const { launch } of [unprepared, changed, taken]) expect(launch).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('ends an application that ignores the request to stop', async () => {
  const pid = join(home, 'pid');
  writeFileSync(join(home, 'Makefile'), "dev:\n\t@trap '' TERM; echo $$$$ > pid; while :; do sleep 0.1; done\n");
  const app = launchApplication('make dev', home, home);
  const child = await vi.waitFor(() => { const value = Number(readFileSync(pid, 'utf8')); if (!value) throw new Error('Not started'); return value; }, 5000);
  await app.stop();
  await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), 2000);
  expect(() => launchApplication('npx serve', home, home)).toThrow('Unknown build tool');
}, 15_000);
