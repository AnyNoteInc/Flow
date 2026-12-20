import { spawn } from 'node:child_process';
import { secretName } from '@flow/shared';

/**
 * Where flow-local keeps the secrets of the local server: the macOS keychain through the
 * flow-keychain helper (S6-01). Values cross only stdin and stdout of the helper, never its
 * arguments, and never come back through the desktop protocol.
 */
export interface SecretStore {
  set(name: string, value: string): Promise<void>;
  get(name: string): Promise<string | undefined>;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
  clear(): Promise<void>;
}

const MISSING = 44;

function call(helper: string, args: string[], input?: string) {
  return new Promise<{ code: number; stdout: Buffer }>((resolve, reject) => {
    const child = spawn(helper, args, { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    // The helper names only the failure; nothing of it is logged here.
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, stdout: Buffer.concat(out) }));
    child.stdin.end(input ?? '');
  });
}

function checked(name: string) {
  return secretName.parse(name);
}

export function keychainStore(options: { helper: string; keychain?: string }): SecretStore {
  const prefix = options.keychain ? ['--keychain', options.keychain] : [];
  const run = async (args: string[], input?: string) => {
    const result = await call(options.helper, [...prefix, ...args], input);
    return result;
  };
  const ok = (result: { code: number }, what: string) => {
    if (result.code !== 0) throw new Error('Keychain ' + what + ' failed');
  };
  return {
    async set(name, value) {
      if (!value || Buffer.byteLength(value) > 16_384) throw new Error('Secret value out of range');
      ok(await run(['set', checked(name)], value), 'write');
    },
    async get(name) {
      const result = await run(['get', checked(name)]);
      if (result.code === MISSING) return undefined;
      ok(result, 'read');
      return result.stdout.toString('utf8');
    },
    async delete(name) {
      ok(await run(['delete', checked(name)]), 'delete');
    },
    async list() {
      const result = await run(['list']);
      ok(result, 'list');
      return result.stdout.toString('utf8').split('\n').filter(Boolean);
    },
    async clear() {
      ok(await run(['clear']), 'clear');
    },
  };
}

/** For tests and for platforms without a keychain helper. */
export function memoryStore(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async set(name, value) { values.set(checked(name), value); },
    async get(name) { return values.get(checked(name)); },
    async delete(name) { values.delete(checked(name)); },
    async list() { return [...values.keys()].sort(); },
    async clear() { values.clear(); },
  };
}
