import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { ReadRefused } from '@flow/integrations';
import { createRedactor } from '@flow/logging';
import { ExternalReadError, ToolRefusal, type ExternalOperation } from '@flow/mcp';
import { createScreenLock } from '@flow/screen';
import type { ObservationSubject, ToolPolicy } from '@flow/shared';
import { seenText } from './browser-reader';
import { localFolderHandlers } from './local-folders';
import { namesHost } from './observation-tools';
import { programAt, localPaths, localRepositories, placePerimeter, refusedPlace, repositoryPerimeter } from './watch-local';
import { appReader, maskLines, observationReader, toolReader, type ScheduledOperation } from './watch-read';

const signal = new AbortController().signal, owner = 'a'.repeat(64);
const reason = (work: Promise<unknown>) => work.then(() => 'read', error => error instanceof ReadRefused ? error.reason : error);
const never = async (): Promise<never> => { throw new Error('Not expected'); };
let base: string, home: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'flow-reading-')));
  home = join(base, 'flow');
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder), { recursive: true });
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe('a file and a folder', () => {
  it('are read as they are now, and only the very place the person chose', async () => {
    const read = localPaths(home), file = join(base, 'report.txt');
    writeFileSync(file, 'Готово\r\nда\u0007');
    const first = await read(file, 'file', '~/report.txt', signal);
    expect(first).toMatchObject({ title: 'report.txt', text: 'Готово\nда ', facts: { size: 19, digest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    writeFileSync(file, 'Готово');
    expect((await read(file, 'file', '~/report.txt', signal)).facts.digest).not.toBe(first.facts.digest);
    // A picture is compared, not shown; a large file is followed by its size and time.
    writeFileSync(file, Buffer.from([0x89, 0x50, 0, 1]));
    expect(await read(file, 'file', '~/report.txt', signal)).toMatchObject({ text: '', facts: { size: 4 } });
    writeFileSync(file, Buffer.alloc(11 * 1024 * 1024, 'a'));
    expect(await read(file, 'file', '~/report.txt', signal)).toEqual({ title: 'report.txt', text: '', facts: { size: 11 * 1024 * 1024, changed: expect.any(String) } });
    const folder = join(base, 'docs');
    mkdirSync(join(folder, 'inner'), { recursive: true });
    writeFileSync(join(folder, 'a.md'), 'a');
    const listed = await read(folder, 'folder', '~/docs', signal);
    expect(listed).toMatchObject({ title: 'docs', facts: { entries: 2 } });
    expect(listed.text.split('\n')).toEqual([expect.stringMatching(/^a\.md · 1 · /), 'inner/']);
    expect(await reason(read(folder, 'file', '~/docs', signal))).toBe('gone');
    expect(await reason(read(join(base, 'none'), 'file', 'none', signal))).toBe('gone');
    // Something else took its place: a link to where nobody chose.
    rmSync(file);
    symlinkSync(join(folder, 'a.md'), file);
    expect(await reason(read(file, 'file', '~/report.txt', signal))).toBe('access');
  });
  it.runIf(process.platform === 'darwin')('name a program by what macOS says of it, and nothing that is not one', async () => {
    const app = join(base, 'Пример.app'), info = '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.sample</string></dict></plist>';
    mkdirSync(join(app, 'Contents'), { recursive: true });
    expect(await programAt(app)).toBeUndefined();
    writeFileSync(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>' + info);
    expect(await programAt(app)).toEqual({ bundle: 'org.example.sample', name: 'Пример' });
    expect(await programAt(base)).toBeUndefined();
  });
  it('never belong to Flow, the system or the settings of other programs', async () => {
    writeFileSync(join(home, 'flow.db'), 'x');
    expect(await reason(localPaths(home)(join(home, 'flow.db'), 'file', 'flow.db', signal))).toBe('access');
    const user = realpathSync(homedir());
    for (const place of [join(user, '.codex', 'auth.json'), join(user, '.ssh', 'id'), join(user, 'Library', 'Mail'), '/etc/passwd', '/private/etc/hosts', '/'])
      expect(await refusedPlace(place, home)).toBeDefined();
  });
});

describe('a repository', () => {
  let db: Storage;
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Вера', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
  beforeEach(async () => { db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') }); });
  afterEach(() => { db.close(); });
  it('shows its branches as git has them, writes nothing there and keeps its code from Codex', async () => {
    const place = join(base, 'code', 'api');
    mkdirSync(place, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: place, env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'Начало');
    git('branch', 'release/1');
    const folders = localFolderHandlers({ db, home, owner: () => owner, window: () => ({}) as never, user: base, dialog: () => ({ showOpenDialog: async () => ({ canceled: false, filePaths: [join(base, 'code')] }) }) as never });
    const added = await folders.handlers['repos.addFolder']({ generation: 1 });
    const node = added.folders[0]!.nodes.find(item => item.kind === 'repository')!;
    const subject = { kind: 'repository' as const, folder: added.folders[0]!.id, node: node.id, name: 'api' };
    const read = localRepositories({ folders }), ran = join(base, 'ran');
    // A repository may name programs to run. Reading it runs none.
    git('config', 'core.fsmonitor', `touch '${ran}' #`);
    rmSync(ran, { force: true });
    const files = readdirSync(join(place, '.git')).sort();
    const all = await read(subject);
    expect(all).toMatchObject({ title: 'api', facts: { branch: 'main', branches: 2 } });
    expect(all.text).toContain('Начало');
    const one = await read({ ...subject, branch: 'release/1' });
    expect(existsSync(ran)).toBe(false);
    expect(readdirSync(join(place, '.git')).sort()).toEqual(files);
    expect(one.facts).toEqual({ commit: git('rev-parse', 'release/1') });
    git('commit', '-q', '--allow-empty', '-m', 'Дальше');
    expect((await read(subject)).facts.digest).not.toBe(all.facts.digest);
    expect((await read({ ...subject, branch: 'release/1' })).facts).toEqual(one.facts);
    expect(await reason(read({ ...subject, branch: 'gone' }))).toBe('gone');
    expect(await reason(read({ ...subject, node: 'f'.repeat(32) }))).toBe('gone');
    // The trap itself works: a plain look of git falls into it.
    git('status');
    expect(existsSync(ran)).toBe(true);
    // Closed until the person opens it, also when they never worked with it here.
    let same = true;
    const asked = { db, home, folders, open: async () => same };
    const both = async () => [await repositoryPerimeter(asked, subject), await placePerimeter(asked, join(place, 'a.txt'))];
    expect(await both()).toEqual([true, true]);
    db.branches.setPerimeter(db.branches.ensure(subject.folder, 'api').id, false);
    expect(await both()).toEqual([false, false]);
    // The flag was turned off for the repository that stood here before.
    same = false;
    expect(await both()).toEqual([true, true]);
  });
});

describe('a tool of a connected server', () => {
  const subject = { kind: 'tool' as const, server: 'jira', tool: 'get_issue', arguments: { key: 'PAY-1' } };
  function tools(run: ExternalOperation['run'], policy: () => ToolPolicy = () => 'allow') {
    const audit = vi.fn();
    const operation = (name: string, rule: () => ToolPolicy): ScheduledOperation => ({ label: 'Задачи · get_issue', description: { name, description: 'x', inputSchema: { type: 'object' } }, parse: args => args, policy: rule, run });
    const state = { ready: true };
    return { audit, state, ...toolReader({ operations: () => state.ready ? [operation('ext_jira__get_issue', policy)] : [], ready: () => state.ready,
      known: (_, name) => ['ext_jira__get_issue', 'ext_jira__search'].includes(name) }, audit) };
  }
  it('is called with the saved data and written down like every other call', async () => {
    const run = vi.fn(async () => ({ untrustedText: 'Готово', truncated: false }));
    const { read, readable, audit } = tools(run);
    expect(readable(owner)).toEqual([{ name: 'ext_jira__get_issue', server: 'jira', tool: 'get_issue', label: 'Задачи · get_issue', about: expect.any(String), inputs: expect.objectContaining({ type: 'object' }) }]);
    expect(await read(owner, subject, signal)).toEqual({ title: 'Задачи · get_issue', text: 'Готово', facts: {} });
    expect(run).toHaveBeenCalledExactlyOnceWith({ key: 'PAY-1' }, expect.objectContaining({ decision: 'allow', subject: expect.objectContaining({ account: owner, role: 'chat', area: 'mcp' }) }));
    expect(audit.mock.calls.map(([entry]) => entry.status)).toEqual(['allowed', 'completed']);
  });
  it('is not called without the right it had, and its answer is dropped when the right went meanwhile', async () => {
    const run = vi.fn(async () => ({ untrustedText: 'x' }));
    expect(await reason(tools(run, () => 'ask').read(owner, subject, signal))).toBe('access');
    // A tool the server has but the person did not allow is not «not found», and a gateway that starts again loses nothing.
    expect(await reason(tools(run).read(owner, { ...subject, tool: 'search' }, signal))).toBe('access');
    expect(await reason(tools(run).read(owner, { ...subject, tool: 'create_issue' }, signal))).toBe('gone');
    const starting = tools(run);
    starting.state.ready = false;
    expect(await reason(starting.read(owner, subject, signal))).toBe('offline');
    expect(run).not.toHaveBeenCalled();
    let policy: ToolPolicy = 'allow';
    const late = tools(async () => { policy = 'deny'; return { untrustedText: 'x' }; }, () => policy);
    expect(await reason(late.read(owner, subject, signal))).toBe('access');
  });
  it('says what the person can do about a failure', async () => {
    for (const [error, expected] of [[new ExternalReadError('authorization'), 'signin'], [new ExternalReadError('tooLarge'), 'unsupported'], [new ToolRefusal('denied'), 'access'], [new Error('x'), 'offline']] as const)
      expect(await reason(tools(async () => { throw error; }).read(owner, subject, signal))).toBe(expected);
    // What a tool says about its own error is not a reading: it would look like a change.
    const { read, audit } = tools(async () => ({ failed: true, untrustedText: 'Too many requests' }));
    expect(await reason(read(owner, subject, signal))).toBe('unsupported');
    expect(audit.mock.calls.map(([entry]) => entry.status)).toEqual(['allowed', 'failed']);
  });
});

describe('a program', () => {
  const subject = { kind: 'app' as const, bundle: 'com.apple.iCal', name: 'Календарь' };
  it('is looked at only while the person allows that, and by one task at a time', async () => {
    const withScreen = createScreenLock();
    let looks = true;
    const view = vi.fn(async () => 'Окно\n  [12] AXStaticText "Встреча"\n  [14] AXGroup\n  13 кнопка\n\n');
    const read = appReader({ looks: () => looks, withScreen, view }, 30);
    expect(await read(subject, signal)).toEqual({ title: 'Календарь', text: 'Окно\nВстреча\nкнопка', facts: {} });
    // The chat works in the programs now: the look is put off, not failed.
    let release!: () => void;
    const chat = withScreen(signal, () => new Promise<void>(done => { release = done; }));
    expect(await reason(read(subject, signal))).toBe('quota');
    release();
    await chat;
    expect(view).toHaveBeenCalledOnce();
    looks = false;
    expect(await reason(read(subject, signal))).toBe('access');
    expect(view).toHaveBeenCalledOnce();
  });
});

describe('the reader', () => {
  const page: Extract<ObservationSubject, { kind: 'page' }> = { kind: 'page', url: 'https://site.example/a', login: true };
  const browser = { proxied: async () => false, page: vi.fn(), api: vi.fn() };
  const redactor = createRedactor();
  const reader = observationReader({ browser, tool: never, path: never, repository: never, app: never, perimeter: async () => true, closed: async () => true, github: 'http://127.0.0.1:1',
    mask: text => maskLines(text, redactor.containsSecret, redactor.text) });
  const target = { owner, subject: page, place: { own: true } };
  it('takes a sign-in form in place of the page for the end of the sign-in', async () => {
    browser.page.mockResolvedValueOnce({ title: 'Вход', text: 'Пароль', password: true, url: 'https://site.example/login' });
    expect(await reader.read(target, signal)).toEqual({ failed: 'signin' });
    browser.page.mockResolvedValueOnce({ title: 'Сборка', text: 'Идёт', password: false, url: 'https://site.example/a' });
    expect(await reader.read(target, signal)).toEqual({ title: 'Сборка', text: 'Идёт', facts: {} });
  });
  it('keeps no secret of a page and follows the rest of it', async () => {
    browser.page.mockResolvedValueOnce({ title: 'Настройки', text: 'Сборка идёт\ntoken=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nГотово', password: false, url: page.url });
    const found = await reader.read(target, signal) as { text: string };
    expect(found.text).toContain('Сборка идёт');
    expect(found.text).toContain('Готово');
    expect(found.text).not.toContain('ghp_abc');
  });
  it('does not read a closed repository for a question in words', async () => {
    const subject = { kind: 'repository' as const, folder: 'x', node: 'y', name: 'api' };
    expect(await reader.read({ owner, subject, place: {}, rule: { kind: 'words', text: 'готово' } }, signal)).toEqual({ failed: 'access' });
  });
  it('leaves GitHub some of its hourly answers', async () => {
    const subject = { kind: 'github' as const, repository: 'o/r', item: 'release' as const, ref: 'latest' };
    const answers = [];
    for (let index = 0; index < 41; index++) answers.push(await reader.read({ owner, subject, place: {} }, signal));
    expect(answers[0]).toEqual({ failed: 'offline' });
    expect(answers.at(-1)).toMatchObject({ failed: 'quota', retryAfter: expect.any(Number) });
  });
});

it('takes the visible text of a page and nothing typed in it', () => {
  expect(seenText(['title "Вход"', 'heading "Сборка"', 'textbox "Имя" [e1] value="секрет"', 'textbox "Пароль" [e2] password', 'link "Все сборки" [e3] https://site.example/', 'broken']))
    .toEqual({ title: 'Вход', text: 'Сборка\nВсе сборки', password: true });
});

it.each([
  ['следи за http://127.0.0.1:3000/build, хорошо?', 'http://127.0.0.1:3000/build', true], ['localhost:3000', 'http://localhost:3000/x', true], ['смотри (https://wiki.corp/a)', 'https://wiki.corp/b', true],
  ['wiki.corp', 'https://wiki.corp/b', true], ['http://127.0.0.1:3000', 'http://127.0.0.1:9000/', false], ['посмотри локальный сервер', 'http://127.0.0.1:3000/', false],
  ['https://site.example/?next=http://10.0.0.1/', 'https://10.0.0.1/', false], ['mywiki.corp', 'https://wiki.corp/', false],
])('knows from «%s» whether the person named %s', (text, address, named) => { expect(namesHost([text], address)).toBe(named); });
