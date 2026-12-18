import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openStorage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { repositoryConfig } from '@flow/shared';
import { examples, repositoryHandlers } from './repositories';

it('permits an exact revocation after graph archival, denies stale sessions and cannot add a stale link', async () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-projects-'));
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder));
  const db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  try {
    const target = examples[0]!;
    let workflows = ['daily'];
    const item = repositoryConfig.parse({ id: target.id, remote: target.remote, source: 'local', agents: [],
      links: target.links, workflows, defaultBranch: 'main', enabled: true, setup: '', test: '' });
    expect(item.perimeter).toBe(true);
    const redactor = createRedactor();
    redactor.protect('pnpm test --run');
    const handlers = repositoryHandlers(db, id => id === 3 ? 'owner' : undefined, redactor, () => workflows, () => {});
    const command = { generation: 3, epoch: db.access.epoch(), expected: null, item };
    const add = handlers['repos.add']!;
    const change = handlers['repos.update']!;
    expect(() => add({ ...command, generation: 4 })).toThrow();
    expect(() => add({ ...command, item: { ...item, test: 'pnpm test --run' } })).toThrow();
    const added = await add(command);
    workflows = [];
    const update = { ...command, epoch: added.epoch, expected: 1 };
    expect(() => change({ ...update, item: { ...item, enabled: false, workflows: ['bad'] } })).toThrow();
    const revoked = await change({ ...update, item: { ...item, enabled: false } });
    expect(revoked.projects[0]?.availability).toBe('disabled');
    expect(() => change({ ...update, epoch: revoked.epoch, expected: 2 })).toThrow();
    expect(db.repos.get(item.id)?.revision).toEqual(2);
    db.setSettings('data', { workspace: 'workspace-alt' });
    workflows = ['daily'];
    expect(() => change({ ...update, epoch: revoked.epoch, expected: 2 })).toThrow();
    const current = await handlers['repos.list']!({ generation: 3 });
    expect(current.projects[0]?.location).toMatch(/^workspace-alt\//);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});
