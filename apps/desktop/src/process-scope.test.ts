import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import type { RepositoryConfig, ServiceConnection } from '@flow/shared';
import { companyTargets, processScope } from './repositories';

let db: Storage, home: string;
// Outside the test profile the repositories come from the company GitLab connection (S6-17.3d1).
const gitlab: ServiceConnection = { kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.example/',
  projects: ['store/catalog-api', 'store/shipping-api'], token: '${secret:company.gitlab.token}' };
const [first, second] = companyTargets([gitlab]);
const config = (target = first!, patch: Partial<RepositoryConfig> = {}): RepositoryConfig => ({
  id: target.id, remote: target.remote, enabled: true, perimeter: false, links: {}, source: 'clone', defaultBranch: 'main',
  setup: 'pnpm install', test: 'pnpm test', agents: ['developer'], workflows: ['payment-incident'], ...patch,
});
const save = (item: RepositoryConfig) => db.repos.save(item, db.repos.get(item.id)?.revision ?? null, db.access.epoch());
beforeEach(async () => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-scope-'));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  db.companyConnections.save(gitlab, null);
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

it('gives a process thread code only from its single open repository', () => {
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'none' });
  // A new repository keeps code inside the perimeter until the flag is cleared.
  save({ ...config(), perimeter: undefined } as unknown as RepositoryConfig);
  expect(db.repos.get(first!.id)?.perimeter).toBe(true);
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'perimeter' });
  save(config());
  expect(processScope(db, 'payment-incident')).toEqual({ code: true, repository: first!.id, location: 'workspace/repos/' + first!.id });
  expect(processScope(db, 'other')).toEqual({ code: false, reason: 'none' });
  db.setSettings('data', { workspace: 'workspace-alt' });
  expect(processScope(db, 'payment-incident')).toMatchObject({ location: 'workspace-alt/repos/' + first!.id });
  save(config(second));
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'several' });
  save(config(second, { perimeter: true }));
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'perimeter' });
  save(config(second, { workflows: [] }));
  save(config(first, { enabled: false }));
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'disabled' });
  // A repository the adapter does not recognise never opens its code.
  save(config(first, { test: 'bash test.sh' }));
  expect(processScope(db, 'payment-incident')).toEqual({ code: false, reason: 'disabled' });
});
