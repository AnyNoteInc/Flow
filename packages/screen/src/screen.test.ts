import { randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { pngData, type ScreenAction, type ScreenView } from '@flow/shared';
import { pruneEvidence, browserProfile, createPlayback, createScreenLock, readScreenshot, saveEvidence, saveScreenshot } from './index.js';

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


const recording: ScreenAction[] = [
  { index: 0, scene: 'cart', text: 'A', next: 'B' },
  { index: 1, scene: 'processing', text: 'B', next: 'C' },
  { index: 2, scene: 'receipt', text: 'C', next: null },
];

function playback() {
  const views: ScreenView[] = [];
  const player = createPlayback(v => views.push(v), () => {});
  const run = randomUUID();
  const thread = randomUUID();
  const signal = new AbortController();
  const changed = Buffer.concat([png, Buffer.from([8])]);
  const window = {
    show: vi.fn(), hide: vi.fn(), render: vi.fn(async (scene: string) => scene === 'cart' ? png : changed),
    snapshot: vi.fn(async () => changed),
  };
  let stop!: (status: 'interrupted') => void;
  const end = vi.fn(async () => {});
  const resumed = vi.fn();
  let disconnect!: () => void;
  const done = player.play(run, thread, window, (_run, _thread, emit, lost) => {
    disconnect = lost;
    return {
    play: async (next, onResume) => {
      if (next) {
        onResume?.();
        resumed(next);
        for (const action of recording.slice(1)) emit(action);
        return 'done';
      }
      emit(recording[0]!);
      return new Promise<'interrupted'>(resolve => { stop = resolve; });
    },
    interrupt: async () => stop('interrupted'), end,
    };
  }, signal.signal);
  return { run, thread, player, disconnect, signal, done, views, window, end, resumed };
}

it('interrupts one replay, takes a fresh snapshot and returns to the same thread', async () => {
  const { run, thread, player, done, views, window, end, resumed } = playback();
  await setImmediate();
  expect(player.status(randomUUID())).toBeNull();
  expect(() => player.takeover({ runId: run, threadId: randomUUID(), revision: 1 })).toThrow('Inactive screen');
  await expect(player.release(player.status(run)!)).rejects.toThrow();
  await player.takeover(player.status(run)!);
  expect(window.show).toHaveBeenCalledOnce();
  expect(player.status(run)?.state).toBe('paused');
  await expect(player.takeover(player.status(run)!)).rejects.toThrow();
  await player.release(player.status(run)!);
  await done;
  expect(resumed).toHaveBeenCalledWith({ index: 0, changed: true });
  expect(window.snapshot).toHaveBeenCalledOnce();
  expect(window.hide).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledOnce();
  expect(views.every(frame => frame.runId === run && frame.threadId === thread)).toBe(true);
  expect(player.status(run)?.state).toBe('done');
  expect(() => player.release(player.status(run)!)).toThrow();
});

it('stops a paused replay without leaking a frame or waiting for release', async () => {
  const { run, player, done, signal, end, resumed } = playback();
  await setImmediate();
  await player.takeover(player.status(run)!);
  signal.abort();
  await expect(done).rejects.toThrow();
  expect(player.status(run)).toMatchObject({ state: 'stopped', frame: null });
  expect(end).toHaveBeenCalledOnce();
  expect(resumed).not.toHaveBeenCalled();
});


it('does not keep an interrupted host alive on the manual handoff', async () => {
  const { run, player, done, end, disconnect } = playback();
  await setImmediate();
  await player.takeover(player.status(run)!);
  disconnect();
  await expect(done).rejects.toThrow('Screen host disconnected');
  expect(player.status(run)).toMatchObject({ state: 'stopped', frame: null });
  expect(player.heldBy()).toBeUndefined();
  expect(end).toHaveBeenCalledOnce();
});

it('discards partial evidence if saving the second frame fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-pair-'));
  const id = randomUUID();
  try {
    await mkdir(join(root, 'state/runs'), { recursive: true });
    await expect(saveEvidence(root, id, 2, { before: png, after: Buffer.alloc(3) }, new AbortController().signal))
      .rejects.toThrow();
    expect(await readdir(join(root, 'state/runs', id))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function edgePlayback() {
  const run = randomUUID();
  const thread = randomUUID();
  const player = createPlayback(vi.fn(), vi.fn());
  const control = new AbortController();
  const final = Buffer.concat([png, Buffer.from('final')]);
  const edited = Buffer.concat([png, Buffer.from('edited')]);
  const window = {
    show: vi.fn(), hide: vi.fn(), render: vi.fn(async (scene: string) => scene === 'cart' ? png : final),
    snapshot: vi.fn(async () => edited),
  };
  let emit!: (action: ScreenAction) => void;
  let finish!: (result: 'interrupted' | 'done') => void;
  let confirm!: () => void;
  let confirmPause!: (accepted: boolean) => void;
  const resume = vi.fn();
  const done = player.play(run, thread, window, (_id, _thread, action) => {
    emit = action;
    return {
      play(input, ready) {
        if (input) { resume(input); confirm = ready!; }
        return new Promise(resolve => { finish = resolve; });
      },
      interrupt() { return new Promise(resolve => { confirmPause = resolve; }); },
      end: vi.fn(async () => {}),
    };
  }, control.signal);
  return { player, window, control, done, final, edited, resume,
    view: () => player.status(run)!,
    action: (index: number) => emit(recording[index]!),
    result: (value: 'done' | 'interrupted') => finish(value),
    paused: (accepted = true) => confirmPause(accepted),
    ready: () => confirm(),
  };
}

it('allows a newer running frame, drains the final action during pause and saves the human snapshot', async () => {
  const edge = edgePlayback();
  edge.action(0);
  await setImmediate();
  const earlier = edge.view();
  edge.action(1);
  await setImmediate();
  expect(() => edge.player.takeover({ ...edge.view(), revision: edge.view().revision + 1 })).toThrow();
  const pause = edge.player.takeover(earlier);
  edge.action(2);
  edge.result('interrupted');
  edge.paused();
  await pause;
  expect(edge.view().state).toBe('paused');
  expect(edge.view().actions).toContain('C');
  expect(() => edge.player.release(earlier)).toThrow();
  const release = edge.player.release(edge.view());
  await setImmediate();
  expect(edge.view().state).toBe('resuming');
  await expect(edge.player.takeover(edge.view())).rejects.toThrow();
  expect(edge.resume).toHaveBeenCalledWith({ index: 2, changed: true });
  edge.ready();
  await release;
  expect(edge.view().state).toBe('running');
  expect(() => edge.player.takeover(earlier)).toThrow();
  const repeat = edge.player.takeover(edge.view());
  edge.paused();
  edge.result('interrupted');
  await repeat;
  const again = edge.player.release(edge.view());
  await setImmediate();
  edge.ready();
  await again;
  edge.result('done');
  expect((await edge.done).after).toEqual(edge.edited);
});

it('never hands off a finished turn and observes a late rejection even after completion', async () => {
  const edge = edgePlayback();
  for (const index of [0, 1]) edge.action(index);
  await setImmediate();
  const pause = edge.player.takeover(edge.view());
  edge.action(2);
  edge.result('done');
  expect((await edge.done).after).toEqual(edge.final);
  edge.paused(false);
  await expect(pause).rejects.toThrow('already completed');
  expect(edge.window.show).not.toHaveBeenCalled();
  expect(edge.view().state).toBe('done');
  edge.control.abort();
  await setImmediate();
});

it('settles both promises if the isolated window fails to open after interruption', async () => {
  const edge = edgePlayback();
  edge.action(0);
  await setImmediate();
  edge.window.show.mockImplementation(() => { throw new Error('Window unavailable'); });
  const pause = edge.player.takeover(edge.view());
  edge.result('interrupted');
  edge.paused();
  await Promise.all([expect(pause).rejects.toThrow('Window unavailable'), expect(edge.done).rejects.toThrow('Window unavailable')]);
  expect(edge.player.heldBy()).toBeUndefined();
});

it('prunes only matching evidence and preserves replaced and unregistered files', async () => {
  const home = await mkdtemp(join(tmpdir(), 'flow-prune-'));
  const id = randomUUID();
  const folder = join(home, 'state/runs', id);
  try {
    await mkdir(folder, { recursive: true });
    const before = await saveScreenshot(home, id, 1, 'before', png);
    const after = await saveScreenshot(home, id, 1, 'after', png);
    await writeFile(join(folder, '1-before.png'), Buffer.concat([png, Buffer.from('new')]));
    await writeFile(join(folder, '2-before.png'), png);
    await expect(pruneEvidence(home, [before, after].map(entry => ({ runId: id, entry, round: 1 })))).rejects.toThrow();
    expect((await readdir(folder)).sort()).toEqual(['1-before.png', '2-before.png']);
  } finally { await rm(home, { recursive: true, force: true }); }
});
