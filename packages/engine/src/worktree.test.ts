import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSampleWorktree } from './worktree.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'flow-worktree-'));
  for (const folder of ['repos', 'worktrees']) await mkdir(join(home, 'workspace', folder), { recursive: true });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('isolates two real linked worktrees, generates a diff, commits locally and removes both', async () => {
  const one = await createSampleWorktree(home, randomUUID());
  const two = await createSampleWorktree(home, randomUUID());
  expect(await readFile(join(one.path, '.git'), 'utf8')).toMatch(/^gitdir: /);
  const first = await one.apply(1);
  expect(first.diff).toContain('diff --git a/checkout.json b/checkout.json');
  expect(first.tests).toHaveLength(1);
  expect((await one.apply(2)).tests).toHaveLength(2);
  expect(await readFile(join(two.path, 'checkout.json'), 'utf8')).toContain('Charge": false');
  expect(await one.commit()).toMatch(/^[a-f0-9]{40,64}$/);
  await Promise.all([one.close(), two.close()]);
  expect(await readdir(join(home, 'workspace/repos'))).toHaveLength(0);
  expect(await readdir(join(home, 'workspace/worktrees'))).toHaveLength(0);
});

it('refuses collisions and outside files, preserving caller data even on cleanup', async () => {
  const id = randomUUID();
  const one = await createSampleWorktree(home, id);
  await expect(createSampleWorktree(home, id)).rejects.toThrow();
  await expect(createSampleWorktree(home, '../bad')).rejects.toThrow();
  const external = join(home, 'external');
  await writeFile(external, 'outside');
  const local = join(one.path, 'checkout.json');
  await unlink(local);
  await link(external, local);
  await expect(one.apply(1)).rejects.toThrow();
  await one.close();
  await one.close();
  await expect(access(one.path)).rejects.toThrow();
  expect(await readFile(external, 'utf8')).toBe('outside');
});

it('refuses to include files staged outside the reviewed patch', async () => {
  const tree = await createSampleWorktree(home, randomUUID());
  try {
    await tree.apply(2);
    await writeFile(join(tree.path, 'extra'), 'not in the patch');
    execFileSync('git', ['add', '--', 'extra'], { cwd: tree.path,
      env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', SystemRoot: process.env.SystemRoot } });
    await expect(tree.commit()).rejects.toThrow('Unexpected staged changes');
  } finally { await tree.close(); }
});
