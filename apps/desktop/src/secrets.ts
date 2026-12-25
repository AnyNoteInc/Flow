import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AsyncEntry } from '@napi-rs/keyring';
import type { Redactor } from '@flow/logging';
import { secretName, secretRef } from '@flow/shared';

type Encryption = Pick<Electron.SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync'
  | 'decryptStringAsync' | 'getSelectedStorageBackend'>;
type Credential = Pick<AsyncEntry, 'getSecret' | 'setSecret' | 'deleteCredential'>;
interface Options {
  encryption: Encryption;
  entry: (name: string) => Credential;
  redactor: Redactor;
  platform?: NodeJS.Platform;
}

export class SecretError extends Error {
  constructor(code: 'missing' | 'unavailable' | 'invalid' | 'forbidden') {
    super(code);
    this.name = 'SecretError';
  }
}

export function createVault({ encryption, entry, redactor, platform = process.platform }: Options) {
  // A read may rotate its ciphertext, so writes to the same entry must wait.
  // An OS prompt for one MCP entry must not stall unrelated credentials.
  const pending = new Map<string, Promise<void>>();

  function operation<T>(name: string, action: (credential: Credential) => Promise<T>, signal?: AbortSignal): Promise<T> {
    // MCP slots have canonical ASCII names. Preserve the existing ordering
    // for other credentials, including platform-specific aliases.
    const queue = /^live-mcp\.[0-9a-f]{64}$/i.test(name) ? name.toLowerCase() : 'default';
    const previous = pending.get(queue) ?? Promise.resolve();
    const result = previous.then(async () => {
      signal?.throwIfAborted();
      if (!secretName.safeParse(name).success) throw new SecretError('invalid');
      if (!await encryption.isAsyncEncryptionAvailable()) throw new SecretError('unavailable');
      if (platform === 'linux' && ['basic_text', 'unknown'].includes(encryption.getSelectedStorageBackend())) {
        throw new SecretError('unavailable');
      }
      signal?.throwIfAborted();
      return action(entry(name));
    }).catch(error => {
      // The platform error can include service names or input. Never forward it.
      if (error instanceof SecretError) throw error;
      throw new SecretError('unavailable');
    });
    const finish = () => { if (pending.get(queue) === tail) pending.delete(queue); };
    const tail: Promise<void> = result.then(finish, finish);
    pending.set(queue, tail);
    return result;
  }

  async function write(credential: Credential, value: string, signal?: AbortSignal) {
    if (!value.length) throw new SecretError('invalid');
    redactor.protect(value);
    const cipher = await encryption.encryptStringAsync(value);
    try {
      signal?.throwIfAborted();
      if (!cipher.length) throw new SecretError('unavailable');
      await credential.setSecret(cipher);
    } finally { cipher.fill(0); }
  }

  async function read(credential: Credential, signal?: AbortSignal) {
    const raw = await credential.getSecret();
    if (!raw) throw new SecretError('missing');
    const cipher = Buffer.from(raw);
    raw.fill(0);
    try {
      signal?.throwIfAborted();
      const { result, shouldReEncrypt } = await encryption.decryptStringAsync(cipher);
      signal?.throwIfAborted();
      if (!result) throw new SecretError('unavailable');
      redactor.protect(result);
      if (shouldReEncrypt) await write(credential, result, signal);
      return result;
    } finally { cipher.fill(0); }
  }

  // Validate the entire request before accessing any credential. Snapshot the input
  // first so it cannot change while waiting for the operating system.
  async function resolve(input: unknown, allowed: ReadonlySet<string>, signal?: AbortSignal): Promise<unknown> {
    const lookups = new Map<string, string>();
    const unsafeFields = new Set(['command', 'args', 'url', 'enabled_tools', 'disabled_tools', 'agents', 'ask']);
    function visit(value: unknown, unsafe = false): unknown {
      if (typeof value === 'string' && value.includes('${secret:')) {
        if (!secretRef.safeParse(value).success) throw new SecretError('invalid');
        const name = value.slice(9, -1);
        if (unsafe || !allowed.has(name)) throw new SecretError('forbidden');
        if (!lookups.has(name)) lookups.set(name, '');
        return lookups.get(name) || value;
      }
      if (Array.isArray(value)) return value.map(item => visit(item, unsafe));
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, field]) => {
          if (key.includes('${secret:')) throw new SecretError('invalid');
          return [key, visit(field, unsafe || unsafeFields.has(key))];
        }));
      }
      return value;
    }
    const snapshot = visit(input);
    for (const name of lookups.keys()) {
      lookups.set(name, await operation(name, credential => read(credential, signal), signal));
    }
    return visit(snapshot);
  }

  return {
    async put(name: string, value: string) {
      await operation(name, credential => write(credential, value));
      return '${secret:' + name + '}';
    },
    async drain() {
      while (pending.size) await Promise.all(pending.values());
    },
    remove: (name: string) => operation(name, credential => credential.deleteCredential()),
    resolve,
  };
}

export type Vault = ReturnType<typeof createVault>;

export function createSystemVault(home: string, encryption: Encryption, redactor: Redactor, nativePath = './keyring.node') {
  const id = createHash('sha256').update(home).digest('hex');
  return createVault({
    encryption, redactor,
    entry(name) {
      // Load the platform addon from the application bundle only, never from FLOW_HOME.
      const native = createRequire(__filename)(nativePath) as { AsyncEntry: typeof AsyncEntry };
      return new native.AsyncEntry('org.flow.secrets.' + id, name, { linux: { store: 'secret-service' } });
    },
  });
}

/**
 * The test build has no OS keychain. Team mode still needs its device token there, so the QA
 * build keeps only the listed names in memory: nothing reaches a file, and a restart forgets them.
 */
export function memoryVault(names: readonly string[] | ((name: string) => boolean), redactor: Redactor): Vault {
  const values = new Map<string, string>();
  const listed = typeof names === 'function' ? undefined : new Set(names);
  const allowed = { has: (name: string) => secretName.safeParse(name).success && (listed ? listed.has(name) : (names as (name: string) => boolean)(name)) };
  const unavailable = async (): Promise<never> => { throw new SecretError('unavailable'); };
  return {
    async put(name: string, value: string) {
      if (!allowed.has(name)) return unavailable();
      redactor.protect(value);
      values.set(name, value);
      return '${secret:' + name + '}';
    },
    async resolve(input: unknown, permitted: ReadonlySet<string>) {
      if (typeof input !== 'string' || !secretRef.safeParse(input).success) return unavailable();
      const name = input.slice(9, -1);
      const value = values.get(name);
      if (!permitted.has(name)) return unavailable();
      if (value === undefined) throw new SecretError('missing');
      return value;
    },
    async remove(name: string) { return values.delete(name); },
    drain: async () => {},
  };
}
