import { mkdtemp, mkdir, readdir, readFile, writeFile, stat, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { Header } from 'tar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createSessionLogger, createRedactor } from '@flow/logging';
import { supportArchive } from './support';

const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
let home: string;
let db: Storage;
let disk: Database.Database;
const onError = vi.fn();

async function start() {
  db = await openStorage(home, { mode: 'replay', migrationsFolder });
  disk = new Database(join(home, 'state/runtime.db'));
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'flow-journals-'));
  await Promise.all(['backups', 'state', ...['archive', 'sessions', 'runs', 'codex', 'processes'].map(name => 'logs/' + name)]
    .map(dir => mkdir(join(home, dir), { recursive: true })));
  await start();
  onError.mockClear();
});
afterEach(async () => {
  disk.close();
  db.close();
  await rm(home, { recursive: true, force: true });
});

it('verifies UTF-8 byte offsets, rejects displaced FTS hits and rescans modified files', async () => {
  const logger = createSessionLogger(home, { onError });
  logger.attachIndex(db.logs);
  const matches = vi.spyOn(db.logs, 'matches');
  logger.log('info', 'one', 'Первая строка с кириллицей');
  logger.log('info', 'two', 'Параллельная работа');
  logger.log('info', 'three', 'Вторая параллельная работа');
  const filter = { source: 'current', text: 'АЛЛЕЛЬН' };
  expect((await logger.query(filter)).map(row => row.seq)).toEqual([3, 2]);
  expect(matches).toHaveBeenCalled();
  expect(await logger.query({ ...filter, text: 'OR "run" NOT (' })).toEqual([]);
  expect((await logger.query({ ...filter, text: 'лл' })).length).toBe(3);
  expect(await logger.query({ ...filter, cursorSession: logger.session, cursor: '3' })).toHaveLength(1);
  const file = join(home, 'logs/sessions', (await readdir(join(home, 'logs/sessions')))[0]!);
  const content = await readFile(file, 'utf8');
  const rows = content.trimEnd().split('\n');
  const offset = Buffer.byteLength(rows[0] + '\n');
  expect(disk.prepare("SELECT offset_bytes FROM log_index WHERE msg LIKE '%two%'").pluck().get()).toBe(offset);
  disk.prepare("UPDATE log_index SET offset_bytes=? WHERE msg LIKE '%three%'").run(offset);
  expect((await logger.query(filter)).map(row => row.seq)).toEqual([2]);
  await writeFile(file, content.replace('Первая строка с кириллицей', 'Изменённое содержание'));
  expect((await logger.query(filter)).map(row => row.seq)).toEqual([3, 2]);
  expect((await logger.query({ source: 'current', text: 'ИЗМЕНЁН' }))[0]?.event).toBe('one');
  await logger.close();
  expect(onError).not.toHaveBeenCalled();
});

it('scopes service files to a single session and removes credentials, images and resume signatures everywhere', async () => {
  const redactor = createRedactor();
  const opaque = 'test-only-opaque-x';
  redactor.protect(opaque);
  const seen = vi.fn();
  const first = createSessionLogger(home, { redactor, onError, onLine: seen });
  first.attachIndex(db.logs);
  first.log('info', 'user.notice', 'Новая сессия');
  first.log('info', 'worker.wait', 'Событие ' + opaque, { source: 'n8n',
    data: { signature: 'hidden-first', resumeToken: 'hidden-second', nested: { screenshot: 'hidden-png', photo: 'data:image/png;base64,hidden' },
      url: 'http://localhost:4321/?signature=hidden-signature', msg: 'Полезные данные' } });
  await first.close();
  const next = createSessionLogger(home, { redactor, onError });
  next.attachIndex(db.logs);
  next.log('warn', 'worker.stop', 'other-session', { source: 'n8n' });
  expect(await next.list({ kind: 'process' })).toMatchObject([{ kind: 'process', id: 'n8n' }]);
  expect(await next.query({ kind: 'process', source: 'n8n' })).toHaveLength(2);
  expect(await next.query({ kind: 'process', source: '../sessions' })).toEqual([]);
  const path = await supportArchive(home, next, first.session);
  expect((await stat(join(home, path))).mode & (process.platform === 'win32' ? 0 : 0o077)).toBe(0);
  const archive = gunzipSync(await readFile(join(home, path)));
  const files = new Map<string, string>();
  for (let i = 0; i < archive.length; ) {
    const header = new Header(archive, i);
    if (header.nullBlock) break;
    expect(header.cksumValid).toBe(true);
    expect(header.type).toBe('File');
    const size = header.size!;
    files.set(header.path!, archive.toString('utf8', i + 512, i + 512 + size));
    i += 512 * (1 + Math.ceil(size / 512));
  }
  expect([...files.keys()]).toEqual(['session.jsonl', 'processes/n8n.jsonl']);
  expect(files.get('session.jsonl')).toContain('user.notice');
  expect(files.get('processes/n8n.jsonl')).not.toContain('user.notice');
  expect(archive.toString()).not.toContain('other-session');
  for (const output of [archive.toString(), JSON.stringify(seen.mock.calls), JSON.stringify(disk.prepare('SELECT * FROM log_index').all()),
    JSON.stringify(await next.query({ source: 'all', text: 'полезные' }))]) {
    expect(output.toLowerCase()).toContain('полезные');
    expect(output).not.toMatch(/test-only-opaque|hidden|data:image/);
  }
  await expect(supportArchive(home, next, '../../outside')).rejects.toThrow();
  await expect(supportArchive(home, next, crypto.randomUUID())).rejects.toThrow();
  await rm(join(home, 'logs/support'), { recursive: true });
  await symlink(join(home, 'backups'), join(home, 'logs/support'), 'junction');
  await expect(supportArchive(home, next, 'current')).rejects.toThrow();
  expect(await readdir(join(home, 'backups'))).toEqual([]);
  await next.close();
  expect(onError).not.toHaveBeenCalled();
});

it('rebuilds rotated and gzipped history after runtime reset and expires old index entries', async () => {
  const first = createSessionLogger(home, { maxBytes: 114, onError });
  first.attachIndex(db.logs);
  const run = crypto.randomUUID();
  const thread = crypto.randomUUID();
  for (let i = 0; i < 3; i++) first.log('info', 'checked', 'Искомое старое событие', { source: 'connectors', run, thread });
  await first.close();
  disk.close();
  db.close();
  await rm(join(home, 'state/runtime.db'));
  await start();
  const old = new Date(Date.now() - 32 * 86_400_000);
  for (const folder of ['sessions', 'runs', 'codex', 'processes/connectors']) {
    const dir = join(home, 'logs', folder);
    for (const name of await readdir(dir)) await utimes(join(dir, name), old, old);
  }
  const next = createSessionLogger(home, { onError });
  next.attachIndex(db.logs);
  next.log('info', 'checked', 'Искомое новое событие');
  expect((await next.query({ source: 'all', text: 'ИСКОМОЕ' }))).toHaveLength(4);
  expect((await next.query({ source: first.session, text: 'ИСКОМОЕ' })).map(row => row.seq)).toEqual([3, 2, 1]);
  expect(await next.query({ source: run, kind: 'run', text: 'ИСКОМОЕ' })).toHaveLength(3);
  expect(await next.query({ source: thread, kind: 'thread', text: 'ИСКОМОЕ' })).toHaveLength(3);
  expect(await next.query({ source: 'connectors', kind: 'process', text: 'ИСКОМОЕ' })).toHaveLength(3);
  expect((await next.list()).find(row => row.id === first.session)?.archived).toBe(true);
  expect(disk.prepare("SELECT COUNT(*) FROM log_index WHERE substr(source,1,8)='archive/'").pluck().get()).toBe(12);
  expect(await supportArchive(home, next, first.session)).toContain(first.session);
  await next.close();
  const archive = join(home, 'logs/archive');
  for (const name of await readdir(archive)) await utimes(join(archive, name), old, old);
  const last = createSessionLogger(home, { onError });
  last.attachIndex(db.logs);
  last.log('info', 'fresh', 'Новый день');
  expect(await last.query({ source: first.session, text: 'Искомое' })).toEqual([]);
  expect(disk.prepare("SELECT COUNT(*) FROM log_index WHERE substr(source,1,8)='archive/'").pluck().get()).toBe(0);
  await last.close();
  expect(onError).not.toHaveBeenCalled();
});

it('reindexes after replacing the secret set with a different set of the same size', async () => {
  const previous = createRedactor();
  previous.protect('opaque-a');
  const first = createSessionLogger(home, { redactor: previous, onError });
  first.attachIndex(db.logs);
  first.log('info', 'one', 'Полезное opaque-b opaque-c');
  await first.close();
  const current = createRedactor();
  current.protect('opaque-b');
  const next = createSessionLogger(home, { redactor: current, onError });
  next.attachIndex(db.logs);
  const query = () => next.query({ source: first.session, text: 'полезное' });
  expect((await query())[0]?.msg).toBe('Полезное [скрыто] opaque-c');
  current.protect('opaque-c');
  await next.list();
  const entries = JSON.stringify(disk.prepare('SELECT * FROM log_index').all());
  expect(entries).toContain('полезное');
  expect(entries).not.toContain('opaque-');
  expect((await query())[0]?.msg).toBe('Полезное [скрыто] [скрыто]');
  await next.close();
  expect(onError).not.toHaveBeenCalled();
});

it('rechecks redaction if credentials become known between submission and the first file write', async () => {
  const redactor = createRedactor();
  const seen = vi.fn();
  const logger = createSessionLogger(home, { redactor, onError, onLine: seen, deferRetention: true });
  logger.attachIndex(db.logs);
  await logger.list();
  logger.log('info', 'safe', 'Полезное opaque-x');
  await Promise.resolve();
  redactor.protect('opaque-x');
  await logger.close();
  const file = join(home, 'logs/sessions', (await readdir(join(home, 'logs/sessions')))[0]!);
  for (const text of [JSON.stringify(seen.mock.calls), JSON.stringify(disk.prepare('SELECT * FROM log_index').all()),
    await readFile(file, 'utf8')]) {
    expect(text).toContain('[скрыто]');
    expect(text).not.toContain('opaque-x');
  }
  expect(onError).not.toHaveBeenCalled();
});

it('ignores secret-like service names and incomplete gzip copies beside valid files', async () => {
  const first = createSessionLogger(home, { onError });
  first.log('info', 'test.event', 'Только один раз');
  await first.close();
  const folder = join(home, 'logs/sessions');
  const file = (await readdir(folder))[0]!;
  const archive = join(home, 'logs/archive');
  const broken = join(archive, file + '.gz');
  const name = 'sk-proj-testonly123';
  await mkdir(join(home, 'logs/processes', name));
  await writeFile(join(home, 'logs/processes', name, '2025-01-01.log'), '');
  for (const path of [broken, join(archive, name + '_2025-01-01.log.gz'),
    join(archive, file.replace(first.session, crypto.randomUUID()) + '.gz')]) await writeFile(path, 'bad gzip');
  const next = createSessionLogger(home, { onError });
  next.attachIndex(db.logs);
  expect(await next.list({ kind: 'process' })).toEqual([]);
  expect(JSON.stringify(disk.prepare('SELECT * FROM log_sources').all())).not.toContain(name);
  expect(await next.query({ source: 'all', text: 'один' })).toHaveLength(1);
  const { gzipSync } = await import('node:zlib');
  await writeFile(broken, gzipSync(await readFile(join(folder, file))));
  const archivePath = await supportArchive(home, next, first.session);
  expect(gunzipSync(await readFile(join(home, archivePath))).toString().match(/test\.event/g)).toHaveLength(1);
  await next.close();
  expect(onError).not.toHaveBeenCalled();
});

it('refreshes the first search hits when redaction changes while a later segment is scanned', async () => {
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor, onError, maxBytes: 160 });
  logger.attachIndex(db.logs);
  logger.log('info', 'one', 'Событие в начале');
  logger.log('info', 'two', 'Событие opaque-late');
  const matches = db.logs.matches;
  let reads = 0;
  vi.spyOn(db.logs, 'matches').mockImplementation((source, text) => {
    if (++reads === 2) redactor.protect('opaque-late');
    return matches(source, text);
  });
  const rows = await logger.query({ source: 'current', text: 'Событие' });
  expect(rows.map(item => item.msg)).toEqual(['Событие [скрыто]', 'Событие в начале']);
  await logger.close();
  expect(onError).not.toHaveBeenCalled();
});
