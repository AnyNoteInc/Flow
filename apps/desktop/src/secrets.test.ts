import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createConfigService } from '@flow/config';
import { openStorage } from '@flow/db';
import { createRedactor, createSessionLogger } from '@flow/logging';
import { requests, serverFile } from '@flow/shared';
import { createVault } from './secrets';

function fixture(options: { rotate?: boolean; weak?: boolean; locked?: boolean } = {}) {
  const records = new Map<string, Buffer>();
  const redactor = createRedactor();
  const encryption = {
    isAsyncEncryptionAvailable: async () => !options.locked,
    getSelectedStorageBackend: () => options.weak ? 'basic_text' as const : 'gnome_libsecret' as const,
    // Test double only: verify the native adapter receives the result of encryptStringAsync.
    encryptStringAsync: vi.fn(async (value: string) => Buffer.concat([randomBytes(12), Buffer.from(value).reverse()])),
    decryptStringAsync: vi.fn(async (value: Buffer) => ({
      result: value.subarray(12).reverse().toString(), shouldReEncrypt: !!options.rotate,
    })),
  };
  const entry = vi.fn((name: string) => ({
    getSecret: async () => records.has(name) ? [...records.get(name)!] : null,
    setSecret: async (bytes: Uint8Array) => { records.set(name, Buffer.from(bytes)); },
    deleteCredential: async () => records.delete(name),
  }));
  const vault = createVault({ platform: 'linux', encryption, entry, redactor });
  return { vault, records, entry, encryption, redactor };
}

it('resolves only authorized references and preserves the original configuration', async () => {
  const { vault, records } = fixture();
  const value = randomUUID();
  const ref = await vault.put('корп-1', value);
  expect(ref).toBe('${secret:корп-1}');
  expect(records.get('корп-1')?.includes(value)).toBe(false);
  const config = { env: { API_TOKEN: ref, LANG: 'ru' }, list: [ref, 1, true, null] };
  await expect(vault.resolve(config, new Set())).rejects.toThrow('forbidden');
  const allowed = new Set(['корп-1']);
  const resolved = await vault.resolve(config, allowed);
  expect(resolved).toEqual({ env: { API_TOKEN: value, LANG: 'ru' }, list: [value, 1, true, null] });
  expect(config.env.API_TOKEN).toBe(ref);
  expect(await vault.remove('корп-1')).toBe(true);
  await expect(vault.resolve(ref, allowed)).rejects.toThrow('missing');
});

it('refuses interpolation, path-like names and unprotected backends', async () => {
  const { vault, entry } = fixture();
  for (const value of ['${secret:}', '${secret:../foo}', 'prefix ${secret:foo}', '${secret:foo}suffix']) {
    await expect(vault.resolve(value, new Set(['foo']))).rejects.toThrow('invalid');
  }
  expect(entry).not.toHaveBeenCalled();
  for (const options of [{ weak: true }, { locked: true }]) {
    const { vault, entry } = fixture(options);
    await expect(vault.put('key', randomUUID())).rejects.toThrow('unavailable');
    expect(entry).not.toHaveBeenCalled();
  }
});

it('rotates ciphertext before a later write without clobbering that write', async () => {
  const { vault, encryption } = fixture({ rotate: true });
  const old = randomUUID();
  const fresh = randomUUID();
  const ref = await vault.put('jira', old);
  const allowed = new Set(['jira']);
  const [value] = await Promise.all([vault.resolve(ref, allowed), vault.put('jira', fresh)]);
  expect(value).toBe(old);
  expect(encryption.encryptStringAsync).toHaveBeenCalledTimes(3);
  expect(await vault.resolve(ref, allowed)).toBe(fresh);
});

it('keeps other MCP credentials usable during an OS prompt and drains all outstanding operations', async () => {
  const { vault, entry } = fixture();
  const first = 'live-mcp.' + 'a'.repeat(64);
  const other = 'live-mcp.' + 'b'.repeat(64);
  const original = randomUUID();
  const independent = randomUUID();
  const ref = await vault.put(first, original);
  const otherRef = await vault.put(other, independent);
  const pending = entry(first);
  let release!: () => void;
  const prompt = new Promise<void>(resolve => { release = resolve; });
  entry.mockImplementationOnce(() => ({
    ...pending, getSecret: async () => { await prompt; return pending.getSecret(); },
  }));
  const waiting = vault.resolve(ref, new Set([first]));
  const removed = vi.fn();
  const remove = vault.remove(first).then(removed);
  const read = vi.fn();
  const otherRead = vault.resolve(otherRef, new Set([other])).then(read);
  const drained = vi.fn();
  const shutdown = vault.drain().then(drained);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(read).toHaveBeenCalledWith(independent);
    expect(removed).not.toHaveBeenCalled();
    expect(drained).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all([waiting, remove, otherRead, shutdown]);
  }
  expect(await waiting).toBe(original);
  expect(removed).toHaveBeenCalledOnce();
  expect(drained).toHaveBeenCalledOnce();
  await expect(vault.resolve(ref, new Set([first]))).rejects.toThrow('missing');
});

it('skips expired reads in the same queue and wipes a late OS result before decryption or rotation', async () => {
  const { vault, entry, encryption } = fixture({ rotate: true });
  const key = 'live-mcp.' + 'c'.repeat(64);
  const ref = await vault.put(key, randomUUID());
  const pending = entry(key);
  const raw = (await pending.getSecret())!;
  let release!: () => void;
  const prompt = new Promise<void>(resolve => { release = resolve; });
  const getSecret = vi.fn(async () => { await prompt; return raw; });
  entry.mockClear().mockImplementation(() => ({ ...pending, getSecret }));
  const turn = new AbortController();
  const read = () => vault.resolve(ref, new Set([key]), turn.signal);
  const results = Promise.allSettled([read(), read()]);
  await new Promise<void>(resolve => setImmediate(resolve));
  turn.abort();
  release();
  expect((await results).map(row => row.status)).toEqual(['rejected', 'rejected']);
  expect(getSecret).toHaveBeenCalledOnce();
  expect(raw.every(byte => byte === 0)).toBe(true);
  expect(encryption.decryptStringAsync).not.toHaveBeenCalled();
  expect(encryption.encryptStringAsync).toHaveBeenCalledOnce();
});

it('contains errors from the OS without returning their private messages', async () => {
  const { vault, encryption } = fixture();
  const secret = randomUUID();
  encryption.encryptStringAsync.mockRejectedValueOnce(new Error(secret));
  await expect(vault.put('key', secret)).rejects.toMatchObject({ message: 'unavailable' });
  expect(await vault.put('key', secret)).toBe('${secret:key}');
});

it('keeps a test value out of every FLOW_HOME file, database and log event', async () => {
  const home = await mkdtemp(join(tmpdir(), 'flow-vault-'));
  const config = createConfigService(home, () => {});
  const db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const { vault, redactor } = fixture();
  const onLine = vi.fn();
  const logs = createSessionLogger(home, { redactor, onLine });
  const value = randomUUID();
  try {
    const ref = await vault.put('jira', value);
    const file = serverFile.parse({ mcp_servers: { jira: { url: 'https://example.org', flow: { token: ref } } } });
    await writeFile(join(home, 'mcp/jira.toml'), '[mcp_servers.jira]\nurl = "https://example.org"\n[mcp_servers.jira.flow]\ntoken = "' + ref + '"\n');
    await vault.resolve(file, new Set(['jira']));
    expect(requests['settings.set'].args.safeParse(['general', { token: value }]).success).toBe(false);
    db.setSettings('data', { logLevel: 'debug' });
    await db.backup();
    logs.log('info', 'test', 'Проверка ' + value, { data: { text: value } });
    await logs.close();
    expect(onLine).toHaveBeenCalledOnce();
    expect(JSON.stringify(onLine.mock.calls).includes(value)).toBe(false);
    for (const path of await readdir(home, { recursive: true, withFileTypes: true })) {
      if (path.isFile()) expect((await readFile(join(path.parentPath, path.name))).includes(value)).toBe(false);
    }
  } finally {
    await logs.close();
    db.close();
    await config.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('checks the full request before retrieving any value and refuses argv interpolation', async () => {
  const { vault, entry } = fixture();
  const ref = '${secret:demo}';
  for (const input of [{ env: { OK: ref, OTHER: '${secret:other}' } }, { command: ref }, { args: ['-t', ref] }]) {
    await expect(vault.resolve(input, new Set(['demo']))).rejects.toThrow('forbidden');
  }
  expect(entry).not.toHaveBeenCalled();
  for (const server of [
    { command: ref }, { command: 'client', args: [ref] }, { command: 'client', enabled_tools: [ref] },
    { url: 'https://example.org?access_token=test' }, { url: 'https://example.org/' + ref },
  ]) expect(serverFile.safeParse({ mcp_servers: { test: server } }).success).toBe(false);
});
