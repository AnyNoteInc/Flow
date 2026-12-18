import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// Inspector-enabled test packages are runnable only by the isolated test launcher.
// Never fall back to the user's home when a parameter or marker is absent.
export function consumeTestProfile(folder?: string, token?: string) {
  try {
    if (!folder || !token || !/^[0-9a-f]{64}$/.test(token)) return;
    const home = realpathSync(folder);
    if (home !== resolve(folder) || !lstatSync(folder).isDirectory() ||
        dirname(home) !== realpathSync(tmpdir()) || !/^flow-[a-z0-9]+-[a-zA-Z0-9]{6}$/.test(basename(home))) return;
    const marker = join(home, '.flow-test-run');
    const info = lstatSync(marker);
    if (!info.isFile() || info.nlink !== 1 || info.size !== token.length || readFileSync(marker, 'utf8') !== token) return;
    unlinkSync(marker);
    return home;
  } catch { return; }
}
