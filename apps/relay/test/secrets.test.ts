import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fileSecrets } from '../src/index.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'flow-secrets-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
function secret(name: string, value: string, mode = 0o400) {
  writeFileSync(join(root, name), value);
  chmodSync(join(root, name), mode);
}

it('reads a private secret file by reference and strips one trailing newline', async () => {
  secret('relay-core', 'value-1\n');
  secret('owner-rw', 'value-2', 0o600);
  const provider = fileSecrets(root);
  expect(await provider.resolve('${secret:relay-core}')).toBe('value-1');
  expect(await provider.resolve('${secret:owner-rw}')).toBe('value-2');
});

it('rejects inline values, traversal, shared permissions, links, empty and multi-line secrets', async () => {
  const provider = fileSecrets(root);
  secret('shared', 'v', 0o440);
  secret('target', 'v');
  symlinkSync(join(root, 'target'), join(root, 'link'));
  linkSync(join(root, 'target'), join(root, 'hard'));
  secret('empty', '');
  secret('lines', 'a\nb');
  await expect(provider.resolve('plain-value')).rejects.toThrow();
  await expect(provider.resolve('${secret:../etc/passwd}')).rejects.toThrow();
  await expect(provider.resolve('${secret:shared}')).rejects.toThrow('Unsafe secret file');
  await expect(provider.resolve('${secret:link}')).rejects.toThrow();
  await expect(provider.resolve('${secret:hard}')).rejects.toThrow('Unsafe secret file');
  await expect(provider.resolve('${secret:empty}')).rejects.toThrow('Unsafe secret file');
  await expect(provider.resolve('${secret:lines}')).rejects.toThrow('Invalid secret value');
  await expect(provider.resolve('${secret:missing}')).rejects.toThrow();
});
