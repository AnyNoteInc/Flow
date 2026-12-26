import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
let home: string, db: Storage;
const open = () => openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../migrations') });
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-local-branches-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await open();
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function setup() {
  const added = db.folders.add('/Users/someone/code', 'f'.repeat(64));
  if (!('id' in added)) throw new Error('no folder');
  const repository = db.branches.ensure(added.id, 'team/pay-api');
  const branch = db.branches.addBranch(repository.id, 'fix/refund', 'main');
  if (!('id' in branch)) throw new Error('no branch');
  return { folder: added.id, repository, branch: branch.id };
}
const push = (branch: string, commit = 'c'.repeat(40)) => ({ id: randomUUID(), branch, repository: 'pay-api', name: 'fix/refund', base: 'main',
  remote: 'https://gitlab.example.com/pay/pay-api.git', commit, commits: [{ id: commit, subject: 'Учесть сумму' }],
  files: [{ path: 'src/Refund.java', status: 'modified' as const, binary: false }], total: { commits: 1, files: 1 }, createdAt: '2026-12-25T10:00:00.000Z' });

it('keeps a repository with its perimeter on, its branches and the folder they hold', () => {
  const { folder, repository, branch } = setup();
  expect(repository.perimeter).toBe(true);
  expect(db.branches.ensure(folder, 'team/pay-api').id).toBe(repository.id);
  expect(() => db.branches.ensure(folder, '../outside')).toThrow();
  db.branches.setPerimeter(repository.id, false);
  expect(db.branches.get(repository.id)?.perimeter).toBe(false);
  expect(db.branches.addBranch(repository.id, 'fix/refund', 'main')).toEqual({ refused: 'exists' });
  expect(db.branches.inFolder(folder)).toBe(1);
  expect(() => db.folders.remove(folder)).toThrow();
  db.branches.removeBranch(branch);
  db.folders.remove(folder);
  expect(db.branches.get(repository.id)).toBeUndefined();
});

const target = 'f'.repeat(64);
it('spends a push card once, for its owner and its very content, and does not repeat an unfinished push', async () => {
  const { branch } = setup();
  const card = db.branches.createPush(owner, push(branch), target);
  expect(db.branches.pending(branch)).toBe(true);
  // The digest of the push address stays with the core: the card the window gets has none.
  expect(db.branches.pushTarget(owner, card.id)).toBe(target);
  expect(db.branches.pushTarget(other, card.id)).toBeUndefined();
  expect(JSON.stringify(db.branches.pushes(owner))).not.toContain(target);
  expect(() => db.branches.createPush(owner, push(branch), target)).toThrow();
  expect(db.branches.pushes(other)).toEqual([]);
  expect(db.branches.decidePush(other, card.id, card.version, card.digest, 'approve')).toBe(false);
  expect(db.branches.decidePush(owner, card.id, card.version, 'e'.repeat(64), 'approve')).toBe(false);
  expect(db.branches.decidePush(owner, card.id, card.version, card.digest, 'approve')).toBe(true);
  expect(db.branches.decidePush(owner, card.id, card.version, card.digest, 'approve')).toBe(false);
  // The application stopped before the push ended: it is marked failed, never sent again by itself.
  db.close();
  db = await open();
  expect(db.branches.recover()).toBe(1);
  expect(db.branches.push(owner, card.id)?.status).toBe('failed');
  expect(db.branches.pending(branch)).toBe(false);
  const next = db.branches.createPush(owner, push(branch, 'd'.repeat(40)), target);
  db.branches.decidePush(owner, next.id, next.version, next.digest, 'approve');
  db.branches.finishPush(next.id, 'pushed', branch, 'd'.repeat(40));
  expect(db.branches.branch(branch)?.pushedCommit).toBe('d'.repeat(40));
  // A card waiting for its branch goes with it.
  const waiting = db.branches.createPush(owner, push(branch, 'e'.repeat(40)), target);
  db.branches.removeBranch(branch);
  expect(db.branches.push(owner, waiting.id)?.status).toBe('rejected');
});
