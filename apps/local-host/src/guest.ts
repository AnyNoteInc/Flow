import { secretName } from '@flow/shared';
import type { SecretStore } from './secrets.js';
import type { VmDriver } from './vm.js';

/** Where the guest keeps the secrets: a tmpfs, so they are gone when the VM stops. */
export const guestSecrets = '/run/flow-secrets';

// The name arrives as $1 and the value on stdin: neither is ever part of the script text.
const writeOne = [
  'set -eu', 'umask 077',
  `mkdir -p ${guestSecrets}`,
  `mountpoint -q ${guestSecrets} || mount -t tmpfs -o size=4m,mode=0700,nosuid,nodev,noexec tmpfs ${guestSecrets}`,
  `cat > "${guestSecrets}/.$1.tmp"`,
  `chmod 0400 "${guestSecrets}/.$1.tmp"`,
  `mv -f "${guestSecrets}/.$1.tmp" "${guestSecrets}/$1"`,
].join('\n');
const prune = [
  'set -eu',
  `mountpoint -q ${guestSecrets} || exit 0`,
  // Every name still wanted comes on stdin, one per line; the rest are removed.
  `keep=$(cat)`,
  `for path in ${guestSecrets}/*; do [ -e "$path" ] || continue; name=$(basename "$path"); printf '%s\\n' "$keep" | grep -qxF -- "$name" || rm -f -- "$path"; done`,
].join('\n');

/** Mirrors the keychain items of flow-local into the guest's tmpfs with mode 0400. */
export async function pushSecrets(driver: VmDriver, secrets: SecretStore) {
  const names = await secrets.list();
  for (const name of names) {
    secretName.parse(name);
    const value = await secrets.get(name);
    if (value === undefined) continue;
    const result = await driver.exec(['sh', '-c', writeOne, 'sh', name], value);
    if (result.code !== 0) throw new Error('Could not place a secret in the VM');
  }
  const result = await driver.exec(['sh', '-c', prune, 'sh'], names.join('\n'));
  if (result.code !== 0) throw new Error('Could not prune secrets in the VM');
}
