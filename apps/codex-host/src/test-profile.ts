import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only records which synthetic fixture is selected. A host/app restart must
// not implicitly authenticate a logged-out fixture or switch to its neighbour.
export function testProfile(directory: string) {
  if (!lstatSync(directory).isDirectory()) throw new Error('Unsafe test directory');
  const path = join(directory, 'fixture-profile');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size !== 2 || info.nlink !== 1)) throw new Error('Invalid fixture profile');
  const raw = info ? readFileSync(path, 'utf8') : '0+';
  if (!/^[01][+-]$/.test(raw)) throw new Error('Invalid fixture profile');
  return {
    index: Number(raw[0]), signedOut: raw[1] === '-',
    save(index: number, signedOut: boolean) {
      const tmp = join(directory, randomUUID() + '.tmp');
      try {
        writeFileSync(tmp, String(index) + (signedOut ? '-' : '+'), { flag: 'wx', mode: 0o600 });
        renameSync(tmp, path);
      } finally { rmSync(tmp, { force: true }); }
    },
  };
}
