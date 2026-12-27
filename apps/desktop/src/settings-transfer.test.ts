import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferFile } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { defaultProcessMemory, paymentRuleFor, internalTool, requests, projectForTransfer, type ImportPreview, type PortableSettings, type ToolPolicy } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localProject } from './access';
import { examples } from './repositories';
import { portableSnapshot, settingsTransfer } from './settings-transfer';

let db: Storage, home: string, path: string;
const owner = 'a'.repeat(64);
const session = randomUUID();
const account = { owner: () => owner, sessionId: () => session };
const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-transfer-'));
  path = join(home, 'flow.export.toml');
  for (const part of ['state', 'backups', 'memory', 'mcp']) mkdirSync(join(home, part));
  db = await openStorage(home, { mode: 'replay', migrationsFolder });
  db.memory(owner).claim();
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { force: true, recursive: true }); });
function seed() {
  db.setSettings('general', { layout: 'compact', theme: 'dark', notifications: false });
  db.setSettings('data', { workspace: 'workspace-alt', runRetentionDays: 17 });
  db.setSettings('codex', { slots: 3 });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: ['repo', 'agent'] });
  db.access.change({ kind: 'source', epoch: db.access.epoch(),
    connection: { source: 'sentry', enabled: true, useReference: true, minutes: 3 } }, localProject);
  db.permissions.set('chat', 'workflow_list', 'deny');
  db.routing.save({ ...paymentRuleFor('billing'), revision: 0, contains: 'Не разглашать эту фразу' });
  const { id, remote, links } = examples[0]!;
  db.repos.save({ id, remote, source: 'clone', links, enabled: true, defaultBranch: 'main', perimeter: true,
    agents: ['reviewer', 'developer'], workflows: ['sentry-fix'], setup: 'pnpm install', test: 'pnpm test' }, null, db.access.epoch());
  writeFileSync(join(home, 'memory/user.md'), 'Личная заметка');
  writeFileSync(join(home, 'mcp/docs.toml'), 'Содержимое сервера');
}

it('writes stable portable values and named references with no session details, approval or free text', async () => {
  seed();
  const redactor = createRedactor();
  redactor.protect('Не разглашать эту фразу');
  const external = { policies: () => [{ origin: { kind: 'user' as const }, endpoint: 'stdio/docs', role: 'chat' as const, name: 'ext_docs__search', policy: 'deny' as const, domain: 'ask' as const }] };
  const save = settingsTransfer({ home, db, account, redactor, external }).handlers['settings.export']!;
  expect(requests['settings.export'].args.safeParse(['elsewhere'])).toEqual(expect.objectContaining({ success: false }));
  expect(await save()).toBe('flow.export.toml');
  const first = readFileSync(path, 'utf8');
  expect(first).toContain('[repos.catalog-api]');
  expect(first).toContain('${secret:sentry}');
  for (const text of [session, owner, home, 'workspace-alt', 'Личная заметка', 'Содержимое сервера', 'Не разглашать',
    'activation', 'revision', 'threadId', 'approved', 'digest', 'credentials', 'trust'])
    expect(first).not.toContain(text);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(transferFile(home, redactor.containsSecret).read().value).toMatchObject({
    format: 1, general: { layout: 'compact', theme: 'dark' }, data: { runRetentionDays: 17 }, codex: { slots: 3 },
    processes: { automatic: ['agent', 'repo'] },
    permissions: { tools: [{ role: 'chat', name: 'workflow_list', policy: 'deny' }], external: external.policies() },
    repos: { 'catalog-api': { links: { sentry_project: 'catalog' }, default_branch: 'main', test: 'pnpm test' } },
    rules: [{ requires_filter: true, enabled: false, project: 'billing' }],
  });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: ['agent', 'repo'] });
  await save();
  expect(readFileSync(path, 'utf8')).toBe(first);
});

it('keeps the previous file intact when serialization or filesystem validation fails', () => {
  const redactor = createRedactor();
  const file = transferFile(home, redactor.containsSecret);
  file.write(portableSnapshot(db, owner));
  const first = readFileSync(path);
  seed();
  const value = portableSnapshot(db, owner);
  redactor.protect('catalog-dev');
  expect(() => file.write(value)).toThrow();
  expect(readFileSync(path)).toEqual(first);
  expect(readdirSync(home).some(name => name.endsWith('.tmp'))).toBe(false);
  expect(() => transferFile(home, () => false).write({ ...value, format: 2 as 1 })).toThrow();
  expect(readFileSync(path)).toEqual(first);
  for (const link of [linkSync, symlinkSync]) {
    const target = join(home, 'state', randomUUID());
    writeFileSync(target, first);
    rmSync(path);
    link(target, path);
    expect(() => file.read()).toThrow();
    expect(() => transferFile(home, () => false).write(value)).toThrow();
    expect(readFileSync(target)).toEqual(first);
  }
});

it('refuses missing sessions, unrelated profiles, unrecognized settings and changed roots', () => {
  const redactor = createRedactor();
  for (const identity of [{ ...account, sessionId: () => undefined }, { ...account, owner: () => 'b'.repeat(64) }])
    expect(settingsTransfer({ home, db, account: identity, redactor }).handlers['settings.export']!()).toEqual({ refused: 'account' });
  const value = portableSnapshot(db, owner);
  const file = transferFile(home, redactor.containsSecret);
  writeFileSync(path, 'format = 99\n');
  expect(() => file.write(value)).toThrow();
  expect(readFileSync(path, 'utf8')).toBe('format = 99\n');
  const dir = join(home, 'mcp');
  const other = transferFile(dir, redactor.containsSecret);
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  expect(() => other.write(value)).toThrow();
});

it('does not replace a snapshot if the core cannot audit the prepared export', () => {
  const save = settingsTransfer({ home, db, account, redactor: createRedactor() }).handlers['settings.export']!;
  save();
  const previous = readFileSync(path);
  db.setSettings('general', { theme: 'dark' });
  vi.spyOn(db, 'trackSetting').mockImplementationOnce(() => { throw new Error('Write failed'); });
  expect(save).toThrow();
  expect(readFileSync(path)).toEqual(previous);
  expect(readdirSync(home).filter(item => item.endsWith('.tmp'))).toEqual([]);
});

it('does not create the temporary snapshot in a substituted parent directory', () => {
  const candidate = join(home, 'mcp');
  const neighbour = join(home, 'memory');
  let swapped = false;
  const file = transferFile(candidate, () => {
    if (!swapped) {
      swapped = true;
      renameSync(candidate, join(home, 'original'));
      symlinkSync(neighbour, candidate, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return false;
  });
  expect(() => file.write(portableSnapshot(db, owner))).toThrow();
  expect(swapped).toBe(true);
  expect(readdirSync(neighbour)).toEqual([]);
});

it('keeps a concurrent human edit between preparation and atomic replacement', () => {
  const file = transferFile(home, createRedactor().containsSecret);
  const snapshot = portableSnapshot(db, owner);
  file.write(snapshot);
  const edited = readFileSync(path, 'utf8') + '# Сохранить ручную правку.\n';
  expect(() => file.write(snapshot, () => writeFileSync(path, edited))).toThrow();
  expect(readFileSync(path, 'utf8')).toBe(edited);
  expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

function prepare() {
  const redactor = createRedactor();
  const file = transferFile(home, redactor.containsSecret);
  const value = portableSnapshot(db, owner);
  value.general.theme = 'dark';
  value.codex.slots = 3;
  value.data.logRetentionDays = 17;
  value.processes.budget = 1300;
  value.memory.memoryMinRemaining = 45;
  value.permissions.browser = 'deny';
  value.connections.jira = { minutes: 2, permitted: false, enabled: true, reference: '${secret:jira}' };
  value.permissions.tools = [{ role: 'analyst', name: 'memory_search', policy: 'deny' }];
  const { id, links, remote } = examples[0]!;
  value.repos[id] = projectForTransfer({ id, links, remote, source: 'clone', enabled: true, defaultBranch: 'main',
    perimeter: false, setup: 'pnpm install', test: 'pnpm test', workflows: ['sentry-fix'], agents: ['reviewer'] });
  value.rules = [{ id: 'payment-errors', project: 'billing', workflowId: 'sentry-fix', eventType: 'issue.created',
    source: 'sentry', state: 'unresolved', priority: 5, windowMinutes: 120, inbox: 'ask', enabled: true, requires_filter: false }];
  value.schedules = [{ workflowId: 'missing', enabled: true, trigger: {
    kind: 'schedule', timeZone: 'UTC', catchUp: true, cron: '0 9 * * 1',
  } }];
  const write = (next: PortableSettings = value) => file.write(next);
  write();
  let user = owner, sessionId = session;
  const confirm = vi.fn<(preview: ImportPreview, windows: string[]) => Promise<boolean>>(async () => true);
  const choices: ToolPolicy[] = ['deny'];
  const notify = vi.fn();
  const commitStep = vi.fn();
  const host = settingsTransfer({ home, db, account: {
    owner: generation => generation === undefined || generation === 1 ? user : undefined,
    sessionId: () => sessionId,
  }, redactor, runtime: {
    active: () => true, exclusive: fn => fn(), confirm, notify, environment: () => ({
      workflow: () => false, toolChoices: () => choices, declarations: [],
    }),
    async prepare(_value, _groups, commit) { commitStep(); commit(); },
  } });
  const select = ({ id, digest }: ImportPreview) => ({ id, digest, generation: 1 });
  const review = async () => {
    const plan = await host.handlers['settings.import']!('flow.export.toml');
    if ('refused' in plan) throw new Error(plan.refused);
    return plan;
  };
  const apply = (arg: ImportPreview) => host.handlers['settings.applyImport']!(select(arg));
  return { choices, value, review, apply, host, confirm, notify, commitStep, write, select, redactor,
    sessionChange() { sessionId = randomUUID(); }, ownerChange() { user = 'b'.repeat(64); } };
}

it('reviews all changes, backs up the previous WAL state and applies only available settings without launching anything', async () => {
  db.setSettings('general', { notifications: false });
  const f = prepare();
  const plan = await f.review();
  expect(plan.changes.find(row => row.attention === 'perimeter')).toMatchObject({ group: 'repos', after: 'Нет' });
  expect(plan.changes.find(row => row.attention === 'access')).toBeDefined();
  expect(plan.warnings.join(' ')).toMatch(/секрет/);
  expect(plan.warnings.join(' ')).toContain('missing');
  expect(db.repos.list()).toEqual([]);
  expect(db.getSettings('general').theme).toBe('light');
  const result = await f.apply(plan);
  if (!result.confirmed) throw new Error('Expected import');
  expect(f.notify).toHaveBeenCalledOnce();
  expect(db.memory(owner).settings().budget).toBe(1300);
  expect(db.getSettings('general').theme).toBe('dark');
  expect(db.getSettings('memory').memoryMinRemaining).toBe(45);
  expect(db.permissions.policy('analyst', 'memory_search')).toBe('deny');
  expect(db.access.source('jira')).toMatchObject({ useReference: true, enabled: false, minutes: 2 });
  expect(db.access.domain('jira')).toBe(false);
  expect(db.access.application()).toBe(false);
  expect(db.repos.list()[0]).toMatchObject({ id: 'catalog-api', perimeter: false });
  expect(db.routing.list()[0]).toMatchObject({ id: 'payment-errors', enabled: false });
  expect(db.schedules.list()).toEqual([]);
  expect(db.runs.active()).toEqual([]);
  const previous = new Database(join(home, result.backup), { readonly: true, fileMustExist: true });
  try {
    expect(previous.pragma('integrity_check', { simple: true })).toBe('ok');
    const prior = previous.prepare("SELECT value FROM settings WHERE name='general'").pluck().get();
    expect(JSON.parse(String(prior))).toEqual({ notifications: false });
    expect(previous.prepare('SELECT count(*) FROM repos').pluck().get()).toBe(0);
  } finally { previous.close(); }
  expect(await f.apply(plan)).toEqual({ confirmed: false, stale: true });
  expect((await f.review()).changes).toEqual([]);
});

it.each(['version', 'parse', 'unknown', 'command', 'credential', 'schedule'])('rejects invalid input before mutation · %s', async failure => {
  const f = prepare();
  const first = readFileSync(path, 'utf8');
  const changes = {
    version: first.replace('format = 1', 'format = 2'),
    parse: first + '\n[invalid\n',
    unknown: 'other = true\n' + first,
    command: first.replace('pnpm install', 'unknown executable'),
    credential: first.replace('${secret:jira}', 'plaintext'),
    schedule: first.replace('0 9 * * 1', '0 9 31 2 *'),
  };
  writeFileSync(path, changes[failure as keyof typeof changes]);
  await expect(f.review()).rejects.toThrow('invalid');
  expect(db.getSettings('general').theme).toBe('light');
  expect(f.confirm).not.toHaveBeenCalled();
});

it.each(['file', 'settings', 'owner', 'session', 'generation', 'cancel', 'timeout', 'concurrent', 'backup', 'transaction', 'during-resize'])(
  'rejects stale or interrupted changes and preserves prior settings · %s', async failure => {
    const f = prepare();
    const plan = await f.review();
    const initial = portableSnapshot(db, owner);
    if (failure === 'file') f.write();
    if (failure === 'settings') db.setSettings('data', { workspace: 'workspace-alt' });
    if (failure === 'owner') f.ownerChange();
    if (failure === 'session') f.sessionChange();
    if (failure === 'timeout') vi.spyOn(Date, 'now').mockReturnValue(Date.parse(plan.expiresAt));
    if (failure === 'cancel') await f.host.handlers['settings.cancelImport']!(f.select(plan));
    if (failure === 'concurrent') f.confirm.mockImplementationOnce(async () => { f.write(); return true; });
    if (failure === 'during-resize') f.commitStep.mockImplementationOnce(() => f.write());
    if (failure === 'backup') vi.spyOn(db, 'snapshot').mockRejectedValueOnce(new Error('Cannot write'));
    if (failure === 'transaction') {
      const saved = db.repos.save;
      vi.spyOn(db.repos, 'save').mockImplementationOnce((...args) => { saved(...args); throw new Error('Interrupted'); });
    }
    const pending = failure === 'generation' ? f.host.handlers['settings.applyImport']!({ ...f.select(plan), generation: 2 }) : f.apply(plan);
    if (failure === 'backup' || failure === 'transaction') await expect(pending).rejects.toThrow();
    else expect(await pending).toEqual({ confirmed: false, stale: true });
    expect(portableSnapshot(db, owner)).toEqual(initial);
    expect(f.notify).not.toHaveBeenCalled();
    expect(db.routing.list()).toEqual([]);
  });

it('requires the native decision and consumes a preview on decline without a backup', async () => {
  const f = prepare();
  f.confirm.mockResolvedValueOnce(false);
  const plan = await f.review();
  expect(await f.apply(plan)).toEqual({ confirmed: false });
  expect(await f.apply(plan)).toEqual({ confirmed: false, stale: true });
  expect(f.commitStep).not.toHaveBeenCalled();
  expect(db.getSettings('general').theme).toBe('light');
  expect(db.backups().backups).toBe(0);
});

it('rejects a protected old value at preview and again before confirmation, including fields removed by import', async () => {
  const f = prepare();
  seed();
  delete f.value.repos['catalog-api']!.links.mattermost_channel;
  f.write();
  const plan = await f.review();
  expect(plan.changes.some(row => row.before === 'catalog-dev')).toBe(true);
  f.redactor.protect('catalog-dev');
  expect(await f.apply(plan)).toEqual({ confirmed: false, stale: true });
  expect(f.confirm).not.toHaveBeenCalled();
  await expect(f.review()).rejects.toThrow('invalid');
});
it('names the update settings in words and keeps a chosen channel the file does not name', async () => {
  const f = prepare();
  expect(portableSnapshot(db, owner).updates).toEqual({ updateCheck: true, updateDownload: true });
  f.write({ ...f.value, updates: { updateCheck: false, updateDownload: false } });
  db.setSettings('updates', { updateChannel: 'stable' });
  const updates = async () => (await f.review()).changes.filter(row => row.group === 'updates').map(({ label, before, after }) => [label, before, after]);
  expect(await updates()).toEqual([['Проверка новых версий', 'Да', 'Нет'], ['Скачивание заранее', 'Да', 'Нет']]);
  f.write({ ...f.value, updates: { updateChannel: 'pilot', updateCheck: true, updateDownload: true } });
  expect(await updates()).toEqual([['Какие версии предлагать', 'Только основные', 'Пробные и основные']]);
});

it('says what stands in the way of a transfer, and never replaces a file that is not an export', async () => {
  const f = prepare();
  const save = f.host.handlers['settings.export']!, read = () => f.host.handlers['settings.import']!('flow.export.toml');
  rmSync(path);
  expect(await read()).toEqual({ refused: 'missing' });
  writeFileSync(path, 'Мои заметки');
  expect([await read(), await save()]).toEqual([{ refused: 'invalid' }, { refused: 'invalid' }]);
  expect(readFileSync(path, 'utf8')).toBe('Мои заметки');
  rmSync(path);
  seed();
  f.redactor.protect('catalog-dev');
  expect(await save()).toEqual({ refused: 'secret' });
  f.ownerChange();
  expect([await read(), await save()]).toEqual([{ refused: 'account' }, { refused: 'account' }]);
});

// S8-13: the real profile transfers the same file, but its repositories stay with the computer they are on.
it('works in the real profile, where repositories are left out and a rule needs its process', async () => {
  const f = prepare();
  const file = readFileSync(path);
  db.close();
  rmSync(home, { recursive: true });
  for (const part of ['state', 'backups', 'memory', 'mcp']) mkdirSync(join(home, part), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder });
  const { handlers } = settingsTransfer({ home, db, account, redactor: createRedactor(), runtime: {
    active: () => true, exclusive: fn => fn(), confirm: async () => true, notify: vi.fn(),
    environment: () => ({ workflow: () => false, toolChoices: () => ['deny'], declarations: [] }), async prepare(_value, _groups, commit) { commit(); },
  } });
  expect(await handlers['settings.export']!()).toEqual({ refused: 'account' });
  db.memory(owner).claim();
  expect(await handlers['settings.export']!()).toBe('flow.export.toml');
  expect(readFileSync(path, 'utf8')).not.toContain('billing-api');
  expect(transferFile(home, () => false).read().value.data.runRetentionDays).toBe(3650);
  writeFileSync(path, file);
  const plan = await handlers['settings.import']!('flow.export.toml');
  if ('refused' in plan) throw new Error(plan.refused);
  expect(plan.changes.map(row => row.group)).not.toContain('repos');
  expect(plan.changes.map(row => row.group)).not.toContain('rules');
  expect(plan.warnings.join(' ')).toMatch(/Репозитории в файле пропущены.*payment-errors/s);
  expect(await handlers['settings.applyImport']!(f.select(plan))).toMatchObject({ confirmed: true });
  expect(db.getSettings('general').theme).toBe('dark');
  expect([db.repos.list(), db.routing.list()]).toEqual([[], []]);
});

it('notifies only about changed rules and excludes local text filters from previews', async () => {
  const f = prepare();
  db.routing.save({ ...paymentRuleFor('billing'), id: 'private', revision: 0, contains: 'Частная строка' });
  f.redactor.protect('Частная строка');
  const plan = await f.review();
  expect(JSON.stringify(plan)).not.toContain('Частная строка');
  expect((await f.apply(plan)).confirmed).toBe(true);
  expect(f.notify).toHaveBeenCalledWith(expect.any(Array), ['payment-errors']);
});
it('refuses to apply a snapshot if its verified database backup is replaced during preparation', async () => {
  const f = prepare();
  f.commitStep.mockImplementationOnce(() => {
    const dir = join(home, 'backups');
    const name = readdirSync(dir).find(item => item.startsWith('before-import-'))!;
    writeFileSync(join(dir, name), 'corrupt');
  });
  await expect(f.apply(await f.review())).rejects.toThrow();
  expect(db.getSettings('general').theme).toBe('light');
});

it('imports only a disabled personal or bot template, accepts the old format and never reinstates a revoked grant', async () => {
  const f = prepare();
  const legacy = { ...f.value };
  delete legacy.communications;
  f.write(legacy);
  expect(transferFile(home,() => false).read().value.communications).toBeUndefined();
  const mails = { channel:'mail',connection:'training-mail' } as const;
  const tg = { channel:'telegram',connection:'tg-personal' } as const;
  const bot = { channel:'mattermost',connection:'mm-notices' } as const;
  const store = db.comms(owner);
  store.configure({ ...store.access(mails), enabled:true,allowReply:true });
  const old = store.access(mails);
  const snapshot = portableSnapshot(db,owner);
  expect(snapshot.communications).toEqual([{channel:'mail',purpose:'personal'}]);
  store.configure({ ...old,enabled:false,allowReply:false });
  f.value.communications = [...snapshot.communications!, { channel:'telegram',purpose:'personal' },{ channel:'mattermost',purpose:'notices' }];
  f.write();
  const text = readFileSync(path,'utf8');
  for (const privateField of [owner,session,mails.connection,'allowReply','@example.invalid','revision','comm_settings'])
    expect(text).not.toContain(privateField);
  const review = await f.review();
  expect(review.changes.filter(row=>row.after==='Шаблон без доступа')).toHaveLength(2);
  expect((await f.apply(review)).confirmed).toBe(true);
  expect(store.access(mails)).toMatchObject({ enabled:false,allowReply:false,revision:2 });
  expect(() => store.configure(old)).toThrow('Stale permissions');
  for (const p of [tg,bot]) {
    expect(store.registered(p)).toBe(true);
    expect(store.access(p)).toMatchObject({ enabled:false,allowReply:false,revision:0 });
    expect(db.comms('c'.repeat(64)).registered(p)).toBe(false);
  }
  for (const profile of [{channel:'mail',purpose:'notices'},{channel:'telegram',purpose:'personal',enabled:true},
    {channel:'telegram',purpose:'personal',connection:'other'}]) {
    expect(() => f.write({ ...f.value,communications:[profile] } as PortableSettings)).toThrow();
  }
});

it('names in the system window what will be deleted and every right that grows, however many there are', async () => {
  db.setSettings('data', { runRetentionDays: 3650, logRetentionDays: 30 });
  const others = internalTool.options;
  for (const name of others) db.permissions.set('chat', name, 'deny');
  db.access.change({ kind: 'application', epoch: db.access.epoch(), enabled: false }, localProject);
  db.setSettings('memory', { memoryEnabled: true });
  const f = prepare();
  f.value.data.runRetentionDays = 1;
  f.value.permissions.browser = 'ask';
  f.choices.push('allow');
  f.value.permissions.tools = [...others.map(name => ({ role: 'chat' as const, name, policy: 'allow' as const })), { role: 'analyst', name: 'memory_search', policy: 'deny' }];
  f.value.memory.memoryEnabled = false;
  f.write();
  f.confirm.mockResolvedValueOnce(false);
  const plan = await f.review();
  expect(await f.apply(plan)).toEqual({ confirmed: false });
  const [, windows] = f.confirm.mock.calls[0]!, text = windows.join('\n');
  expect(windows.length).toBeGreaterThan(1);
  expect(windows[0]).toContain('Хранение истории в днях · Без срока → 1');
  expect(windows[0]).toContain('Хранение журналов в днях · 30 → 17');
  expect(windows[0]).toMatch(/удал[^.]*безвозвратно/);
  expect(text).toContain('Работа агента в программах · Запретить → Спрашивать');
  for (const line of ['Код внутри периметра · — → Нет', 'Включено · — → Да', 'Установка · — → pnpm install']) expect(text).toContain('catalog-api · ' + line);
  for (const name of others) expect(text).toContain('chat · ' + name + ' · Запретить → Разрешить');
  // What gets narrower is only counted here: the comparison shows it.
  expect(text).not.toContain('analyst · memory_search');
  expect(text).not.toContain('Память чатов');
  expect(text).toMatch(/Остальные изменения · \d+/);
  for (const window of windows) { expect(window.length).toBeLessThan(2500); expect(window.split('\n').length).toBeLessThan(32); }
});
