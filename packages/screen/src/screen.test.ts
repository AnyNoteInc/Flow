import { randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { pngData } from '@flow/shared';
import { browserProfile, createScreenLock, readScreenshot, saveScreenshot } from './index.js';

it('serializes three owners, skips aborted waiters and waits through real cleanup', async () => {
  const lock = createScreenLock();
  const trace: string[] = [];
  const first = new AbortController();
  const second = new AbortController();
  const third = new AbortController();
  let close!: () => void;
  const cleanup = new Promise<void>(resolve => { close = resolve; });
  const task = lock(first.signal, async () => {
    trace.push('start');
    await cleanup;
    trace.push('closed');
    first.signal.throwIfAborted();
  });
  const skipped = lock(second.signal, async () => { trace.push('skipped'); });
  const next = lock(third.signal, async () => { trace.push('next'); });
  const last = lock(third.signal, async () => { trace.push('last'); });
  await setImmediate();
  second.abort();
  await expect(skipped).rejects.toThrow();
  first.abort();
  await setImmediate();
  expect(trace).toEqual(['start']);
  close();
  await expect(task).rejects.toThrow();
  await Promise.all([next, last]);
  expect(trace).toEqual(['start', 'closed', 'next', 'last']);
  await expect(lock(first.signal, async () => 1)).rejects.toThrow();
  await expect(lock(third.signal, async () => 2)).resolves.toBe(2);
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
it('binds evidence to a run and round and refuses links, stale hashes and unsafe paths', async () => {
  const home = await mkdtemp(join(tmpdir(), 'flow-screenshot-'));
  const id = randomUUID();
  const runs = join(home, 'state/runs');
  const directory = join(runs, id);
  const file = join(directory, '2-before.png');
  try {
    await mkdir(runs, { recursive: true });
    const frame = await saveScreenshot(home, id, 2, 'before', png);
    expect(pngData.parse(await readScreenshot(home, id, 2, frame))).toBe('data:image/png;base64,' + png.toString('base64'));
    await expect(saveScreenshot(home, id, 2, 'before', png)).rejects.toThrow();
    await expect(saveScreenshot(home, id, 2, 'after', Buffer.alloc(33))).rejects.toThrow();
    await expect(readScreenshot(home, '../test', 2, frame)).rejects.toThrow();
    await expect(readScreenshot(home, id, 4, frame)).rejects.toThrow();
    await expect(readScreenshot(home, id, 3, frame)).rejects.toThrow();
    await expect(readScreenshot(home, id, 2, { ...frame, digest: '0'.repeat(64) })).rejects.toThrow();
    const copy = join(home, 'copy.png');
    await link(file, copy);
    await expect(readScreenshot(home, id, 2, frame)).rejects.toThrow();
    await unlink(file);
    await symlink(copy, file);
    await expect(readScreenshot(home, id, 2, frame)).rejects.toThrow();
    await unlink(file);
    await copyFile(copy, file);
    const changed = Buffer.from(png);
    changed[32] = 4;
    await writeFile(file, changed);
    await expect(readScreenshot(home, id, 2, frame)).rejects.toThrow();
    await rename(directory, directory + '-moved');
    await symlink(directory + '-moved', directory, 'dir');
    await expect(saveScreenshot(home, id, 1, 'after', png)).rejects.toThrow();
  } finally { await rm(home, { recursive: true, force: true }); }
});


it('refuses a replaced FLOW_HOME before writing profiles or evidence', async () => {
  const base = await mkdtemp(join(tmpdir(), 'flow-screen-root-'));
  try {
    const home = join(base, 'home');
    const target = join(base, 'other');
    await mkdir(join(home, 'state/browser'), { recursive: true });
    await mkdir(join(home, 'state/runs'));
    await rename(home, target);
    await symlink(target, home, 'dir');
    await expect(browserProfile(home)).rejects.toThrow('Invalid profile root');
    await expect(saveScreenshot(home, randomUUID(), 1, 'before', png)).rejects.toThrow('Invalid profile root');
  } finally { await rm(base, { recursive: true, force: true }); }
});
