import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { computerMailInput } from '@flow/shared';
import { exchangeMail, readPreviews } from './exchange-mail';

const window = { since: '2026-12-20T06:00:00Z', until: '2026-12-21T06:00:00Z' };
const wrap = (text: string) => '-----BEGIN UNTRUSTED DATA-----\n' + text + '\n-----END UNTRUSTED DATA-----';
const row = { received: '2026-12-20T09:00:00+03:00', id: 'm', from: 'user@example.test', unread: false,
  subject: 'Сверка', untrusted_preview: wrap('Проверить\nтаблицу'), cc: ['ignored'], untrusted_body: 'ignored' };
const select = (messages: unknown[], partial = false) =>
  readPreviews({ messages, partial }, window, text => text.includes('защищённое'));

it('rechecks the exact interval, converts to Moscow time and accepts only distinct read previews', () => {
  const result = select([row, row, { ...row, id: 'old', received: '2026-12-20T05:59:59Z' },
    { ...row, id: 'new', received: window.until }]);
  expect(result).toEqual({ complete: true, items: [
    { date: '2026-12-20 09:00', sender: row.from, subject: row.subject, preview: 'Проверить таблицу' },
  ] });
  expect(select([], true).complete).toBe(false);
  const batch = select(Array.from({ length: 60 }, (_, i) => ({ ...row, id: String(i) })));
  expect(batch.complete).toBe(false);
  expect(batch.items).toHaveLength(50);
});

it.each([{ unread: true }, { unread: undefined }, { received: '2026-12-20T09:00:00' }, { from: null },
  { untrusted_preview: 'нет маркеров' }, { untrusted_preview: wrap(wrap('скрыто')) },
  { untrusted_preview: wrap('защищённое значение') }, { subject: 'Пароль для доступа' },
  { subject: 'Подтвердите аккаунт', untrusted_preview: wrap('Введите 123456 в приложении') },
  { subject: 'Verify your email', untrusted_preview: wrap('Open https://example.test/123456') },
  { untrusted_preview: wrap('Ссылка https://example.test/?access_token=example') },
  { untrusted_preview: wrap('Значение https://example.test/защищённое') },
  { untrusted_preview: wrap('См. [страница](https://example.test/)') },
  { untrusted_preview: wrap('https://example.test/') }])('discards ambiguous or unsafe previews %j', change => {
  expect(select([{ ...row, ...change }])).toEqual({ complete: false, items: [] });
});

it('keeps safe text around web links without passing the addresses or their paths to Codex', () => {
  const found = select([{ ...row, untrusted_preview: wrap(
    'Встреча в среду.\nЗапись https://example.test/recording?view=1\nТаблица во вложении. HTTPS://example.test/docs') }]);
  expect(found.complete).toBe(true);
  expect(found.items[0]?.preview).toBe('Встреча в среду. Запись Таблица во вложении.');
  expect(JSON.stringify(found)).not.toContain('example.test/');
});

it('also rejects split login codes at the last private model input check', () => {
  expect(computerMailInput.safeParse([{ id: '1', subject: 'Verify your email', preview: 'Enter 123456 to continue' }]).success).toBe(false);
});

let root = '';
afterEach(() => { if (root) { rmSync(root, { recursive: true, force: true }); root = ''; } });

it.skipIf(process.platform === 'win32')('binds only the fixed local connector and invalidates changes without launching it', () => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'flow-okno-'));
  for (const dir of ['mcp', '.local/bin', 'Library/Application Support/okno']) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  const binary = join(root, '.local/bin/perry');
  const config = join(root, 'Library/Application Support/okno/config.toml');
  const source = join(root, 'mcp/okno.toml');
  const file = '[mcp_servers.okno]\ncommand = "' + binary + '"\nargs = ["tools","okno","mcp","serve"]\n';
  const client = exchangeMail(root, () => false, root);
  expect(client.fingerprint()).toBeUndefined();
  writeFileSync(binary, Buffer.from('cffaedfe' + '00'.repeat(32), 'hex'), { mode: 0o700 });
  writeFileSync(config, 'test', { mode: 0o600 });
  writeFileSync(source, file);
  const id = client.fingerprint();
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect(client.fingerprint()).toBe(id);
  writeFileSync(config, 'changed');
  expect(client.fingerprint()).not.toBe(id);
  for (const suffix of ['enabled=false', 'disabled_tools=["search_mail"]', 'env={ TEST="value" }', 'flow={desktop_only=true}']) {
    writeFileSync(source, file + suffix);
    expect(client.fingerprint()).toBeUndefined();
  }
  writeFileSync(source, file.replace('"serve"', '"something"'));
  expect(client.fingerprint()).toBeUndefined();
  writeFileSync(source, file);
  chmodSync(binary, 0o777);
  expect(client.fingerprint()).toBeUndefined();
  chmodSync(binary, 0o700);
  unlinkSync(config);
  symlinkSync(source, config);
  expect(client.fingerprint()).toBeUndefined();
});
