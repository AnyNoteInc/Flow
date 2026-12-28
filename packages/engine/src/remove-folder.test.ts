import { spawn } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeFolder } from './remove-folder.js';

let home: string, folder: string, outside: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flow-remove-'));
  [folder, outside] = [join(home, 'folder "one"'), join(home, 'outside')];
  for (const path of [folder, outside]) mkdirSync(path);
  for (let i = 0; i < 20; i++) writeFileSync(join(outside, 'f' + i), 'mine\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('deletes a folder with its links, not what they lead to, and takes a missing one for deleted', async () => {
  symlinkSync(outside, join(folder, 'link'));
  await removeFolder(folder);
  expect([existsSync(folder), readdirSync(outside).length]).toEqual([false, 20]);
  await removeFolder(folder);
  await removeFolder(join(home, 'missing', 'x'));
  symlinkSync(outside, folder);
  await removeFolder(folder);
  expect([existsSync(folder), readdirSync(outside).length]).toEqual([false, 20]);
});

it.skipIf(process.platform !== 'darwin')('deletes what a build left read-only', async () => {
  chmodSync(join(outside, 'f0'), 0o444);
  for (const mode of [0o555, 0o000]) {
    mkdirSync(join(folder, 'ro'), { recursive: true });
    writeFileSync(join(folder, 'ro', 'file'), 'x');
    mkdirSync(join(folder, 'ro', 'deeper'), 0o000);
    linkSync(join(outside, 'f0'), join(folder, 'ro', 'hard'));
    chmodSync(join(folder, 'ro'), mode);
    await removeFolder(folder);
    expect(existsSync(folder)).toBe(false);
    expect(statSync(join(outside, 'f0')).mode & 0o777).toBe(0o444);
  }
});

it.skipIf(process.platform !== 'darwin')('touches nothing outside while a process swaps folders for links', async () => {
  // Folders and links to the same place take turns: a delete by path lists the folder and then deletes through the link.
  const swap = spawn(process.execPath, ['-e', `const fs = require('node:fs'), [dir, out] = process.argv.slice(1);
    const names = fs.readdirSync(out), quiet = job => { try { job(); } catch {} };
    for (let n = 0; ; n++) {
      quiet(() => fs.mkdirSync(dir));
      for (let i = 0; i < 60; i++) { const d = dir + '/d' + i;
        quiet(() => fs.unlinkSync(d)); quiet(() => fs.mkdirSync(d)); quiet(() => fs.writeFileSync(d + '/' + names[n % names.length], 'x')); }
      for (let i = 0; i < 60; i++) { const d = dir + '/d' + i;
        quiet(() => fs.renameSync(d, dir + '/old' + i + '-' + n)); quiet(() => fs.symlinkSync(out, d)); }
    }`, folder, outside], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 12 && readdirSync(outside).length === 20; i++) {
      await vi.waitFor(() => expect(existsSync(join(folder, 'd59'))).toBe(true), { timeout: 10_000, interval: 1 });
      await removeFolder(folder).catch(() => undefined);
    }
    expect(readdirSync(outside)).toHaveLength(20);
  } finally { swap.kill('SIGKILL'); await new Promise(done => swap.exitCode === null && swap.signalCode === null ? swap.on('exit', done) : done(undefined)); }
}, 60_000);
