import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { evidence, runId, type Verification } from '@flow/shared';

type Evidence = Verification['screenshots'][number];
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const maxBytes = 2 * 1024 * 1024;

async function checked(root: string, name: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid profile root');
  const path = join(root, name);
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid profile directory');
  return path;
}

export async function browserProfile(home: string) {
  const directory = await checked(await checked(home, 'state'), 'browser');
  const path = await mkdtemp(join(directory, 'replay-'));
  const initial = await lstat(path);
  let closed = false;
  return {
    path,
    async close() {
      if (closed) return;
      await checked(await checked(home, 'state'), 'browser');
      const current = await lstat(path);
      if (!current.isDirectory() || initial.dev !== current.dev || initial.ino !== current.ino) {
        throw new Error('Replaced browser profile');
      }
      await rm(path, { recursive: true, force: true, maxRetries: 5 });
      closed = true;
    },
  };
}

async function pathFor(home: string, run: string, round: number, key: Evidence['key'], create = false) {
  const id = runId.parse(run);
  evidence.shape.key.parse(key);
  if (!Number.isInteger(round) || round < 1 || round > 3) throw new Error('Invalid round');
  const runs = await checked(await checked(home, 'state'), 'runs');
  if (create) {
    try { await mkdir(join(runs, id), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  return join(await checked(runs, id), round + '-' + key + '.png');
}
function hashPng(bytes: Buffer) {
  if (bytes.length > maxBytes || bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      ![bytes.readUInt32BE(16), bytes.readUInt32BE(20)].every(size => size > 0 && size <= 2560)) {
    throw new Error('Invalid PNG');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

const replayLabels = { before: 'Перед оплатой', after: 'После оплаты' };
export async function saveScreenshot(home: string, run: string, round: number, key: Evidence['key'], bytes: Buffer,
  labels: Record<Evidence['key'], string> = replayLabels) {
  const digest = hashPng(bytes);
  const path = await pathFor(home, run, round, key, true);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  return evidence.parse({ key, label: labels[key], digest });
}

export async function readScreenshot(home: string, run: string, round: number, entry: Evidence) {
  const { key, digest } = evidence.parse(entry);
  const path = await pathFor(home, run, round, key);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error('Invalid artifact');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await file.stat();
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino ||
        current.size !== info.size || current.nlink !== 1) throw new Error('Changed artifact');
    const bytes = Buffer.alloc(current.size);
    const { bytesRead } = await file.read(bytes, 0, current.size, 0);
    if (bytesRead !== current.size || hashPng(bytes) !== digest) throw new Error('Wrong screenshot');
    return 'data:image/png;base64,' + bytes.toString('base64');
  } finally { await file.close(); }
}


export async function saveEvidence(home: string, run: string, round: number, frames: Record<Evidence['key'], Buffer>,
  signal: AbortSignal, labels?: Record<Evidence['key'], string>) {
  const saved: Evidence[] = [];
  try {
    for (const key of ['before', 'after'] as const) {
      signal.throwIfAborted();
      saved.push(await saveScreenshot(home, run, round, key, frames[key], labels));
    }
    signal.throwIfAborted();
    return saved;
  } catch (error) {
    for (const entry of saved) {
      try {
        await readScreenshot(home, run, round, entry);
        await unlink(await pathFor(home, run, round, entry.key));
      } catch { /* Never remove a file if its owner or content changed. */ }
    }
    throw error;
  }
}

// The DB selects only terminal runs and gives the digest of each reviewed
// screenshot. Unknown files, even ones named like evidence, stay untouched.
export async function pruneEvidence(home: string, expired: { runId: string; round: number; entry: Evidence }[]) {
  let failed = false;
  const touched = new Set<string>();
  for (const { runId: run, round, entry } of expired) {
    try {
      const path = await pathFor(home, run, round, entry.key);
      const info = await lstat(path);
      await readScreenshot(home, run, round, entry);
      const current = await lstat(await pathFor(home, run, round, entry.key));
      if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== 1 || current.ctimeMs !== info.ctimeMs)
        throw new Error('Replaced evidence');
      await unlink(path);
      touched.add(run);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed = true;
    }
  }
  for (const run of touched) {
    const folder = await checked(await checked(await checked(home, 'state'), 'runs'), runId.parse(run));
    if ((await readdir(folder)).length === 0) await rmdir(folder);
  }
  if (failed) throw new Error('Unverified evidence retained');
}
