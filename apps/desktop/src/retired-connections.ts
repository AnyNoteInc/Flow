import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { connectionSecretName, retiredConnections, type RetiredKind } from '@flow/shared';
import type { Vault } from './secrets';

interface Options {
  home: string;
  store: { list(): { name: string; kind: RetiredKind }[]; remove(name: string): void };
  vault: Pick<Vault, 'remove'>;
}

/**
 * S8-03, S8-04: secrets and files of connections «Поток» no longer has. It runs at every start: names first, then the keychain,
 * then the row, which is the only place that names the secrets. A locked keychain leaves the row for the next start.
 * Without such rows nothing touches the keychain. Answers how many connections are left.
 */
export async function clearRetiredConnections({ home, store, vault }: Options) {
  let left = 0;
  for (const { name, kind } of store.list()) try {
    for (const slot of retiredConnections[kind]) await vault.remove(connectionSecretName(name, slot));
    if (kind === 'telegram') await vault.remove('telegram-db.' + name);
    store.remove(name);
  } catch { left++; }
  // The encrypted sessions of TDLib: one folder per connection, named by 24 characters of a hash.
  const root = join(home, 'state', 'telegram');
  if (await lstat(root).then(info => info.isDirectory(), () => false)) {
    for (const entry of await readdir(root))
      if (/^[0-9a-f]{24}$/.test(entry)) await rm(join(root, entry), { recursive: true, force: true, maxRetries: 3 });
  }
  return left;
}
