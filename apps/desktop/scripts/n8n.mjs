import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { extract } from 'tar';
import { safeArchiveEntry } from '../../../packages/engine/src/component.ts';

const machO = new Set(['cffaedfe', 'cefaedfe', 'cafebabe', 'feedfacf', 'feedface']);

async function files(folder) {
  return (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

/** What the system would load or run: "mac", "other" for ELF and PE, or undefined for everything else. */
export async function nativeKind(path) {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4), 0, 4, 0);
    const magic = buffer.toString('hex', 0, bytesRead);
    if (machO.has(magic)) return 'mac';
    if (magic === '7f454c46' || magic.startsWith('4d5a')) return 'other';
  } finally { await file.close(); }
}

/** Mach-O files of the n8n tree, relative to it. Everything else there is data and is covered by the seal. */
export async function nativeFiles(folder) {
  const found = [];
  for (const path of await files(folder)) if (await nativeKind(path) === 'mac') found.push(relative(folder, path));
  return found.sort();
}

/**
 * The pilot has no component server, so n8n ships inside the app, like Codex and TDLib. It lies unpacked:
 * then the signature of the app covers every file of it, and nothing is unpacked at each start.
 * Binaries of other systems and processors are dropped, they could not run here anyway.
 */
export async function installN8n(archives, folder, arch, versions) {
  const platform = 'darwin-' + arch;
  await mkdir(folder, { recursive: true });
  await extract({
    file: join(resolve(archives), 'n8n-' + versions.n8n + '-' + platform + '.tar.gz'), cwd: folder,
    strict: true, preservePaths: false, preserveOwner: false,
    filter: (name, entry) => {
      if (!safeArchiveEntry(name, entry.type)) throw new Error('Unexpected entry in the n8n archive: ' + name);
      return true;
    },
  });
  const info = JSON.parse(await readFile(join(folder, 'component.json'), 'utf8'));
  assert.deepEqual([info.n8n, info.platform, info.node.split('.')[0]], [versions.n8n, platform, versions.node],
    'Unexpected n8n component');
  const cpu = arch === 'x64' ? 'x86_64' : arch;
  let dropped = 0;
  for (const path of await files(folder)) {
    const kind = await nativeKind(path);
    if (!kind) continue;
    if (kind === 'mac' && execFileSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim().split(' ').includes(cpu)) continue;
    await rm(path);
    dropped++;
  }
  await chmod(join(folder, 'node'), 0o755);
  console.log('n8n ' + info.n8n + ' · ' + platform + ' · dropped ' + dropped + ' foreign binaries');
}
