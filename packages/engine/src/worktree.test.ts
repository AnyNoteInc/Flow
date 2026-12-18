import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSampleWorktree, prepareWorkspace, sampleIds, removeStrandedSample } from './worktree.js';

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
  const final = await one.apply(2);
  expect(final.tests).toHaveLength(2);
  expect(await readFile(join(two.path, 'checkout.json'), 'utf8')).toContain('Charge": false');
  await expect(one.commit(first.diff)).rejects.toThrow('Unapproved diff');
  const revision = await one.commit(final.diff);
  expect(revision).toMatch(/^[a-f0-9]{40,64}$/);
  expect(await one.commit(final.diff)).toBe(revision);
  await expect(one.commit(first.diff)).rejects.toThrow('Unapproved diff');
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
    const { diff } = await tree.apply(2);
    await writeFile(join(tree.path, 'extra'), 'not in the patch');
    execFileSync('git', ['add', '--', 'extra'], { cwd: tree.path,
      env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', SystemRoot: process.env.SystemRoot } });
    await expect(tree.commit(diff)).rejects.toThrow('Unexpected staged changes');
  } finally { await tree.close(); }
});

it('rejects redirected Git object storage and a changed worktree registry before commit', async () => {
  const id = randomUUID();
  const tree = await createSampleWorktree(home, id);
  try {
    const { diff } = await tree.apply(2);
    const repos = join(home, 'workspace', 'repos');
    const root = join(repos, (await readdir(repos))[0]!, '.git');
    const objects = join(root, 'objects');
    const displaced = join(home, 'displaced');
    await rename(objects, displaced);
    const previous = await readdir(displaced, { recursive: true });
    await symlink(displaced, objects, 'junction');
    await expect(tree.commit(diff)).rejects.toThrow('Untrusted Git metadata');
    expect(await readdir(displaced, { recursive: true })).toEqual(previous);
    await unlink(objects);
    await rename(displaced, objects);
    await writeFile(join(root, 'worktrees', id, 'commondir'), displaced);
    await expect(tree.commit(diff)).rejects.toThrow('Worktree changed');
  } finally { await tree.close(); }
});


it('cleans only matching owned paths after restart, rejecting replacements and links', async () => {
  const id = randomUUID();
  const tree = await createSampleWorktree(home, id);
  const other = await createSampleWorktree(home, randomUUID());
  const moved = join(home, 'original');
  await rename(tree.path, moved);
  await mkdir(tree.path);
  await writeFile(join(tree.path, 'keep'), 'safe');
  await expect(removeStrandedSample(home, id)).rejects.toThrow();
  expect(await readFile(join(tree.path, 'keep'), 'utf8')).toBe('safe');
  await rename(tree.path, join(home, 'saved'));
  await symlink(other.path, tree.path, 'junction');
  await expect(removeStrandedSample(home, id)).rejects.toThrow();
  await unlink(tree.path);
  await rename(moved, tree.path);
  await removeStrandedSample(home, id);
  await removeStrandedSample(home, id);
  await expect(access(tree.path)).rejects.toThrow();
  await other.apply(1);
  await other.close();
});

it('validates both registration links before removing a legacy sample', async () => {
  const id = randomUUID();
  const tree = await createSampleWorktree(home, id);
  const repos = await realpath(join(home, 'workspace/repos'));
  const old = join(repos, 'sample-aBc123');
  await rename(join(repos, 'sample-' + id), old);
  await unlink(join(old, '.flow-rehearsal'));
  const registry = join(old, '.git/worktrees', id);
  await writeFile(join(tree.path, '.git'), 'gitdir: ' + registry + '\n');
  const link = join(registry, 'gitdir');
  await writeFile(link, join(home, 'outside'));
  await expect(removeStrandedSample(home, id)).rejects.toThrow();
  await writeFile(link, join(await realpath(tree.path), '.git') + '\n');
  await removeStrandedSample(home, id);
  expect(await readdir(repos)).toEqual([]);
  await expect(access(tree.path)).rejects.toThrow();
});


it('does not follow a replacement link at the root of FLOW_HOME during normal or crash cleanup', async () => {
  const id = randomUUID();
  const tree = await createSampleWorktree(home, id);
  const moved = home + '-moved';
  await rename(home, moved);
  try {
    await symlink(moved, home, 'junction');
    await expect(tree.close()).rejects.toThrow();
    await expect(removeStrandedSample(home, id)).rejects.toThrow();
    expect(await readdir(join(moved, 'workspace/worktrees'))).toEqual([id]);
    expect(await readdir(join(moved, 'workspace/repos'))).toEqual(['sample-' + id]);
  } finally {
    await rm(home, { force: true, recursive: true });
    await rename(moved, home);
  }
});

it('handles an unfinished folder switch, validates the target and recovers both locations', async () => {
  const alternate = join(home, 'workspace-alt');
  await mkdir(alternate);
  expect(await sampleIds(home)).toEqual(new Set());
  await prepareWorkspace(home, 'workspace-alt');
  await expect(prepareWorkspace(home, '../outside' as never)).rejects.toThrow();
  const id = randomUUID();
  const sample = await createSampleWorktree(home, id, 'workspace-alt');
  expect(sample.path).toBe(join(alternate, 'worktrees', id));
  expect(await sampleIds(home)).toEqual(new Set([id]));
  await removeStrandedSample(home, id);
  expect(await sampleIds(home)).toEqual(new Set());
  await rm(alternate, { recursive: true });
  await symlink(join(home, 'workspace'), alternate, 'junction');
  await expect(prepareWorkspace(home, 'workspace-alt')).rejects.toThrow();
});
