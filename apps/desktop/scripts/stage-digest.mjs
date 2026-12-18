import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function stageDigest(stage) {
  const digest = createHash('sha256');
  async function add(name) {
    const path = join(stage, name);
    const entry = await lstat(path);
    if (entry.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await add(join(name, child));
      return;
    }
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Unsupported staged resource');
    digest.update(JSON.stringify([name, entry.mode, entry.size]) + '\n');
    for await (const chunk of createReadStream(path)) digest.update(chunk);
  }
  for (const file of ['app', 'resources', 'icon.png']) await add(file);
  return digest.digest('hex');
}
