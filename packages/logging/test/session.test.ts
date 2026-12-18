import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createRedactor, createSessionLogger } from '../src/index.js';

let home: string;
let sessions: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'flow-logs-'));
  sessions = join(home, 'logs/sessions');
  for (const folder of ['sessions', 'processes', 'archive']) await mkdir(join(home, 'logs', folder), { recursive: true });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('removes credentials from disk, process copies, data keys, and the live stream', async () => {
  const redactor = createRedactor();
  const onLine = vi.fn();
  const onError = vi.fn();
  const logger = createSessionLogger(home, { redactor, onLine, onError });
  const known = 'protected-test$value';
  redactor.protect(known);
  logger.log('info', 'core.start', 'Сеанс начат');
  logger.log('warn', 'worker.message',
    'before ' + known + ' Authorization: Basic b64-sensitive\nAPI_TOKEN="fake-apikey"\nBearer token.example\n'
      + 'https://user:pass@example.org?q=search&access_token=query-token\nsk-proj-111111111111111\n'
      + 'glpat-111111111111111\n-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----',
    {
      source: 'codex-host',
      data: { [known]: known, context: [{ Authorization: 'secret-header', accessToken: 'generic-sensitive' }],
        field: encodeURIComponent(known), screenshot: 'forbidden-image', keep: 'safe context' },
    });
  await logger.close();
  expect(onError).not.toHaveBeenCalled();
  expect(onLine).toHaveBeenCalledTimes(2);
  const dir = join(home, 'logs/processes/codex-host');
  const session = await readFile(join(sessions, (await readdir(sessions))[0]!), 'utf8');
  const worker = await readFile(join(dir, (await readdir(dir))[0]!), 'utf8');
  for (const output of [session, worker, JSON.stringify(onLine.mock.calls), JSON.stringify(await logger.query({ source: 'current' }))]) {
    expect(output).toContain('safe context');
    expect(output).not.toMatch(/protected-test|b64-sensitive|fake-apikey|token\.example|user:pass|query-token|11111111|private-material|secret-header|generic-sensitive|forbidden-image/);
  }
  const rows = session.trim().split('\n').map(row => JSON.parse(row));
  expect(rows[0]).toMatchObject({ session: logger.session, level: 'info', event: 'core.start', source: 'core', seq: 1 });
  expect(rows[1]).toMatchObject({ session: logger.session, level: 'warn', source: 'codex-host', seq: 2 });
});

it('rotates by size and day, lists sessions and filters events newest first', async () => {
  let now = new Date('2026-01-02T12:30:00Z');
  const logger = createSessionLogger(home, { maxBytes: 160, now: () => now });
  logger.log('debug', 'test.ignore', 'Не сохраняется');
  logger.log('info', 'core.start', 'Сеанс запущен');
  logger.configure({ logLevel: 'debug' });
  logger.log('debug', 'config.changed', 'Обновлены настройки');
  now = new Date('2026-01-03T00:00:00Z');
  logger.log('error', 'worker.error', 'Ошибка', { source: 'mcp-gateway' });
  await logger.close();
  const files = await readdir(sessions);
  expect(files).toHaveLength(3);
  expect(files).toContain('2026-01-02_' + logger.session + '.1.jsonl');
  expect(files).toContain('2026-01-03_' + logger.session + '.jsonl');
  expect(await logger.list()).toMatchObject([{ kind: 'session', id: logger.session }]);
  const rows = await logger.query({ source: logger.session });
  expect(rows.map(r => r.seq)).toEqual([3, 2, 1]);
  expect((await logger.query({ source: 'current', level: 'debug', text: 'НАСТРОЙКИ' }))[0]?.seq).toBe(2);
  expect((await logger.query({ source: 'current', cursor: '2' })).map(r => r.seq)).toEqual([1]);
  expect(await logger.query({ source: '../../file' })).toEqual([]);
});

it('archives expired session files and removes only expired Flow archives', async () => {
  const first = createSessionLogger(home);
  first.log('info', 'old.event', 'Старый сеанс');
  await first.close();
  const name = (await readdir(sessions))[0]!;
  const expired = new Date(Date.now() - 31 * 86_400_000);
  await utimes(join(sessions, name), expired, expired);
  const next = createSessionLogger(home);
  next.log('info', 'new.event', 'Новый сеанс');
  await next.close();
  const file = join(home, 'logs/archive', name + '.gz');
  expect(gunzipSync(await readFile(file)).toString()).toContain('old.event');
  expect(await readdir(sessions)).not.toContain(name);
  await utimes(file, expired, expired);
  const unrelated = join(home, 'logs/archive/other.gz');
  await writeFile(unrelated, 'unrelated');
  await utimes(unrelated, expired, expired);
  const last = createSessionLogger(home);
  last.log('info', 'last.event', 'Последний сеанс');
  await last.close();
  expect(await readdir(join(home, 'logs/archive'))).toEqual(['other.gz']);
});

it('refuses symlink destinations and does not publish unwritten entries', async () => {
  const onError = vi.fn();
  const onLine = vi.fn();
  const now = new Date();
  const logger = createSessionLogger(home, { now: () => now, onError, onLine });
  const target = join(home, 'outside');
  await writeFile(target, 'unchanged');
  await symlink(target, join(sessions, now.toISOString().slice(0, 10) + '_' + logger.session + '.jsonl'));
  logger.log('info', 'core.start', 'Сеанс начат');
  await logger.close();
  expect(onError).toHaveBeenCalledOnce();
  expect(onLine).not.toHaveBeenCalled();
  expect(await readFile(target, 'utf8')).toBe('unchanged');
});

it('masks overlapping values, escaped JSON and inline images before searching', async () => {
  const redactor = createRedactor();
  const logger = createSessionLogger(home, { redactor });
  logger.log('info', 'test', 'opaque-sensitive-more');
  await logger.close();
  redactor.protect('opaque-sensitive');
  redactor.protect('opaque-sensitive-more');
  expect(redactor.text('opaque-sensitive-more')).toBe('[скрыто]');
  expect(redactor.text(JSON.stringify({ password: 'private"text' }))).not.toContain('text');
  expect(redactor.text('code_verifier=secret-value')).not.toContain('secret-value');
  expect(redactor.clean({ code_verifier: 'value' })).toEqual({ code_verifier: '[скрыто]' });
  expect(redactor.text('http%3A%2F%2Flocalhost%2Fauth%2Fcallback%3Fcode%3Dtest')).toBe('[скрыто]');
  expect(redactor.text('data:image/png;base64,abcd')).toBe('[скрыто]');
  expect(redactor.text('http://localhost:9999/auth/callback?code=example&state=example')).toBe('[скрыто]');
  expect(redactor.text('x'.repeat(5000))).toBe('[скрыто]');
  const message = 'x'.repeat(5000);
  expect(redactor.text(message + ' opaque-sensitive-more', 16_000)).toBe(message + ' [скрыто]');
  expect(await logger.query({ source: 'current', text: 'opaque-sensitive' })).toEqual([]);
  expect(await logger.query({ source: 'current', text: 'скрыто' })).toHaveLength(1);
});

it('never runs retention before the saved policy is loaded', async () => {
  const previous = createSessionLogger(home);
  previous.log('info', 'core.start', 'Начало');
  await previous.close();
  const old = join(sessions, (await readdir(sessions))[0]!);
  const date = new Date(Date.now() - 31 * 86_400_000);
  await utimes(old, date, date);
  const current = createSessionLogger(home, { deferRetention: true });
  current.log('info', 'core.start', 'Начало');
  await current.list();
  current.configure({ logRetentionDays: 90 });
  current.log('info', 'storage.ready', 'Загрузка завершена');
  await current.close();
  expect(await readdir(sessions)).toHaveLength(2);
});
