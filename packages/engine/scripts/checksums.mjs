import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// The publisher reads exactly two ASCII spaces and LF on every platform.
export async function componentChecksums(folder, platform) {
  if (!['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'].includes(platform)) throw new Error('Unknown platform');
  const archives = (await readdir(folder, { withFileTypes: true })).filter(file => file.name.endsWith('.tar.gz'));
  const seen = new Set();
  const lines = [];
  for (const file of archives) {
    const [, component, target] = /^(n8n|tdlib)-\d+\.\d+\.\d+-([a-z0-9-]+)\.tar\.gz$/.exec(file.name) ?? [];
    if (!file.isFile() || !component || seen.has(component) || target !== platform) {
      throw new Error('Unexpected component file');
    }
    seen.add(component);
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(join(folder, file.name))) digest.update(chunk);
    lines.push(digest.digest('hex') + '  ' + file.name + '\n');
  }
  if (!seen.has('n8n')) throw new Error('Missing n8n component');
  await writeFile(join(folder, 'SHA256SUMS-' + platform + '.txt'), lines.sort().join(''), { flag: 'wx' });
}

if (import.meta.main) await componentChecksums(process.argv[2], process.argv[3]);
