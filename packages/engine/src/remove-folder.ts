import { execFile } from 'node:child_process';
import { lstat, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { quoted } from './local-repos.js';

const run = (profile: string, program: string, args: string[]) => new Promise<void>(done =>
  execFile('/usr/bin/sandbox-exec', ['-p', profile, program, ...args], { env: {}, timeout: 300_000, maxBuffer: 16_777_216 }, () => done()));

/**
 * Deletes a folder that a command of the repository could write to, and may still be writing to. A folder swapped for a link
 * meanwhile would lead a plain recursive delete to the person's files, so on macOS it runs where nothing else can be written.
 * What a build left read-only goes too. The folder above must be out of reach of such commands.
 */
export async function removeFolder(folder: string) {
  const parent = await realpath(dirname(folder)).catch(() => undefined);
  if (!parent) return;
  const path = join(parent, basename(folder)), found = () => lstat(path).catch(() => undefined);
  if (!await found()) return;
  if (process.platform === 'darwin') {
    const profile = ['(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)', '(allow file-write* (literal "/dev/null"))',
      `(allow file-write* (subpath ${quoted(path)}))`].join('\n');
    await run(profile, '/bin/rm', ['-rf', path]);
    if (await found()) {
      // Only the folders: a file may be a hard link, and its rights are those of the other name too.
      await run(profile, '/usr/bin/find', ['-P', path, '-type', 'd', '!', '-perm', '-0700', '-exec', '/bin/chmod', 'u+rwx', '{}', ';']);
      await run(profile, '/bin/rm', ['-rf', path]);
    }
  } else await rm(path, { recursive: true, force: true, maxRetries: 3 });
  if (await found()) throw new Error('Folder not removed');
}
