import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Redactor } from '@flow/logging';
import { secretName } from '@flow/shared';
import { createVault, type Vault } from './secrets';

type Boundary = Pick<Electron.SafeStorage,'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>;

// Public deterministic fixture material allows the same disposable home to
// reopen offline. This test double must never wrap a real secret.
export function trainingStorage(home: string): Boundary {
  const derive = () => createHash('sha256').update('Flow disposable recording v1\n' + home).digest();
  return {
    async isAsyncEncryptionAvailable() { return true; },
    async encryptStringAsync(plaintext) {
      const key = derive(), nonce = randomBytes(12);
      try {
        const cipher = createCipheriv('aes-256-gcm',key,nonce);
        const body = Buffer.concat([cipher.update(plaintext,'utf8'),cipher.final()]);
        return Buffer.concat([nonce,cipher.getAuthTag(),body]);
      } finally { key.fill(0); }
    },
    async decryptStringAsync(blob) {
      const key = derive();
      try {
        const decipher = createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
        decipher.setAuthTag(blob.subarray(12,28));
        const value = Buffer.concat([decipher.update(blob.subarray(28)),decipher.final()]);
        try { return { result: value.toString('utf8'), shouldReEncrypt: false }; }
        finally { value.fill(0); }
      } finally { key.fill(0); }
    },
  };
}

type Encryption = Parameters<typeof createVault>[0]['encryption'];

/**
 * What the test vault encrypts with. macOS and Windows have safeStorage in the test build. A Linux machine without a
 * keyring, such as a CI runner, has not, and createVault rightly refuses it there; the test build then takes the training
 * cipher above, whose key comes from the temporary home. It is for training secrets only.
 */
export function testEncryption(home: string, system: Encryption, platform: NodeJS.Platform = process.platform): Encryption {
  return platform === 'linux' ? { ...trainingStorage(home), getSelectedStorageBackend: () => 'gnome_libsecret' } : system;
}

function parse(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid test vault');
  const entries = Object.entries(value);
  if (entries.length > 64 || entries.some(([name, cipher]) => !secretName.safeParse(name).success || typeof cipher !== 'string' ||
      !/^[A-Za-z0-9+/]{4,65536}={0,2}$/.test(cipher))) throw new Error('Invalid test vault');
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * S7-09: the test build has no OS keychain, and a process must still go on after a restart there. Only the test build
 * keeps the listed names in one file of the temporary FLOW_HOME: each value is a cipher (`testEncryption`), the file is the user's only (0600) and never a link. The OS keychain is not touched.
 */
export function testVault(home: string, encryption: Encryption, names: (name: string) => boolean, redactor: Redactor): Vault {
  const path = join(home, 'state', 'test-vault.json');
  let queue: Promise<unknown> = Promise.resolve();
  async function load(): Promise<Record<string, string>> {
    const info = await lstat(path).catch(() => undefined);
    if (!info) return {};
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 1_000_000) throw new Error('Untrusted test vault');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return parse(JSON.parse(await handle.readFile('utf8'))); } finally { await handle.close(); }
  }
  async function save(values: Record<string, string>) {
    const next = path + '.next';
    await rm(next, { force: true });
    const handle = await open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(parse(values))); await handle.sync(); } finally { await handle.close(); }
    await rename(next, path);
  }
  const serial = <T>(action: () => Promise<T>) => {
    const result = queue.then(action);
    queue = result.catch(() => undefined);
    return result;
  };
  const vault = createVault({
    encryption, redactor,
    entry(name) {
      if (!names(name)) throw new Error('Unlisted secret');
      return {
        getSecret: () => serial(async () => {
          const value = (await load())[name];
          return value ? Buffer.from(value, 'base64') : undefined;
        }) as Promise<Uint8Array | undefined> as never,
        setSecret: (cipher: Uint8Array) => serial(async () => {
          await save({ ...await load(), [name]: Buffer.from(cipher).toString('base64') });
        }),
        deleteCredential: () => serial(async () => {
          const values = await load();
          const found = Object.hasOwn(values, name);
          delete values[name];
          if (found) await save(values);
          return found;
        }),
      };
    },
  });
  return vault;
}
