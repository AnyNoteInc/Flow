import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRedactor } from '@flow/logging';
import { testVault } from './test-vault';

// Test double only: a cipher that is not the value.
const encryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret' as const,
  encryptStringAsync: async (value: string) => Buffer.concat([randomBytes(12), Buffer.from(value).reverse()]),
  decryptStringAsync: async (value: Buffer) => ({ result: value.subarray(12).reverse().toString(), shouldReEncrypt: false }),
};
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'flow-test-vault-'));
  await mkdir(join(home, 'state'));
});
afterEach(() => rm(home, { recursive: true, force: true }));
const open = () => testVault(home, encryption, name => name.startsWith('browser.') || name.startsWith('n8n.'), createRedactor());

it('keeps only listed ciphers in a file of the profile that only its user reads, and outlasts a restart', async () => {
  const value = 'Robot-' + randomBytes(8).toString('hex');
  await open().put('browser.account', value);
  await open().put('n8n.api', 'key-' + value);
  const file = join(home, 'state', 'test-vault.json');
  expect((await lstat(file)).mode & 0o777).toBe(0o600);
  expect(await readFile(file, 'utf8')).not.toContain(value);
  const again = open();
  expect(await again.resolve('${secret:browser.account}', new Set(['browser.account']))).toBe(value);
  await expect(again.resolve('${secret:browser.account}', new Set(['n8n.api']))).rejects.toThrow();
  await expect(again.put('company.token', value)).rejects.toThrow();
  await again.remove('browser.account');
  await expect(again.resolve('${secret:browser.account}', new Set(['browser.account']))).rejects.toThrow('missing');
  expect(await again.resolve('${secret:n8n.api}', new Set(['n8n.api']))).toBe('key-' + value);
});

it('refuses a file that others may read or that is a link', async () => {
  const file = join(home, 'state', 'test-vault.json');
  await writeFile(file, '{}', { mode: 0o644 });
  await chmod(file, 0o644);
  await expect(open().put('browser.account', 'value')).rejects.toThrow();
  await rm(file);
  await writeFile(join(home, 'other.json'), '{}', { mode: 0o600 });
  await symlink(join(home, 'other.json'), file);
  await expect(open().resolve('${secret:browser.account}', new Set(['browser.account']))).rejects.toThrow();
});
