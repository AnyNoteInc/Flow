import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const stamp = '.flow-ephemeral';
// Earlier versions could leave «lab-editor» profiles behind after a crash.
const name = /^(?:lab-(?:test|editor)|replay)-[a-zA-Z0-9]{6}$/;

async function identity(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error('Replaced profile directory');
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

async function lineage(root: string) {
  const state = dirname(root);
  if (basename(state) !== 'state' || basename(root) !== 'n8n') throw new Error('Invalid lab root');
  const ids = await Promise.all([identity(dirname(state)), identity(state), identity(root)]);
  return ids.join('/');
}

async function fingerprint(path: string, parent: string) {
  return createHash('sha256').update(parent + '/' + basename(path) + '/' + await identity(path)).digest('hex');
}

async function marked(path: string, value: string) {
  const file = join(path, stamp);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size !== 64) return false;
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await fd.stat();
    return current.isFile() && current.ino === info.ino && current.dev === info.dev && current.nlink === 1 &&
      current.size === 64 && await fd.readFile('utf8') === value;
  } finally { await fd.close(); }
}

async function remove(path: string, value: string) {
  const root = dirname(path);
  if (!name.test(basename(path)) || value !== await fingerprint(path, await lineage(root)) || !await marked(path, value) ||
      value !== await fingerprint(path, await lineage(root))) throw new Error('Replaced lab');
  await rm(path, { recursive: true, force: true, maxRetries: 4 });
}

export async function ephemeralProfile(root: string, kind: 'lab-test' | 'replay') {
  const parent = await lineage(root);
  const path = await mkdtemp(join(root, kind + '-'));
  const value = await fingerprint(path, parent);
  if (parent !== await lineage(root)) throw new Error('Replaced lab');
  await writeFile(join(path, stamp), value, { mode: 0o600, flag: 'wx' });
  return { path, close: () => remove(path, value) };
}

// A name alone is never evidence that a directory belongs to a crashed process.
export async function cleanLabs(root: string) {
  const parent = await lineage(root);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !name.test(entry.name)) continue;
    const path = join(root, entry.name);
    const value = await fingerprint(path, parent);
    if (await marked(path, value).catch(() => false)) await remove(path, value);
  }
}
