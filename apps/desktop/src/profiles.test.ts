import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openStorage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { prepareWorkspace } from '@flow/engine';
import { teamPackages } from './team-packages';
import { profileService } from './profiles';
import { examples, localLocation } from './repositories';
import { projectWorkspaces } from './project-workspaces';

it('does not substitute a lower layer for a broken role or skill and binds decisions to the selected origin', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-roles-'));
  for (const dir of ['state', 'backups', 'agents', 'skills', 'mcp', 'workflows', 'packages/dept/skills/check/scripts'])
    mkdirSync(join(home, dir), { recursive: true });
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  const owner = () => 'a'.repeat(64);
  const redactor = createRedactor();
  const teams = teamPackages(home, db, owner, redactor, vi.fn(), vi.fn());
  const service = profileService(home, db, owner, teams, redactor, vi.fn());
  const pool = projectWorkspaces(home, db);
  try {
    const markdown = '---\nname: check\ndescription: Example\n---\nTest.';
    writeFileSync(join(home, 'packages/dept/skills/check/SKILL.md'), markdown);
    const { name, digest, revision } = teams.view(owner()).teams[0]!;
    await teams.handlers['packages.decide']!({ generation: 1, name, digest, revision, decision: 'approve' });
    const get = () => service.catalog(owner()).entries.find(entry => entry.row.name === 'check')!.row;
    const row = get();
    const ref = { path: row.path, revision: row.revision, digest: row.digest };
    service.decide({ ref, action: 'approve', generation: 1 });
    expect(get().status).toBe('approved');
    mkdirSync(join(home, 'skills/check/Scripts'), { recursive: true });
    writeFileSync(join(home, 'skills/check/SKILL.md'), 'Malformed');
    expect(get().status).toBe('invalid');
    writeFileSync(join(home, 'skills/check/SKILL.md'), markdown);
    expect(get()).toMatchObject({ status: 'pending', origin: { kind: 'user' } });
    rmSync(join(home, 'skills/check'), { recursive: true });
    expect(get()).toMatchObject({ status: 'pending', origin: { kind: 'team' } });
    expect(() => service.decide({ ref, action: 'approve', generation: 1 })).toThrow();

    await prepareWorkspace(home, 'workspace');
    const { id, remote } = examples[0]!;
    db.repos.save({ id, remote, enabled: true, perimeter: false, links: {}, source: 'local',
      defaultBranch: 'main', setup: 'pnpm install', test: 'pnpm test', agents: ['developer'], workflows: [] }, null, db.access.epoch());
    const project = db.repos.get(id)!;
    await pool.run(id, project.revision, () => true, async () => {});
    const root = join(home, localLocation(project), '.flow');
    mkdirSync(join(root, 'agents'));
    writeFileSync(join(root, 'agents/developer.md'), 'Invalid');
    const developer = service.catalog(owner(), id).entries.find(entry => entry.row.name === 'developer')!;
    expect(developer.row).toMatchObject({ origin: { kind: 'repo', key: id }, status: 'invalid' });
    expect(developer.details).toBeUndefined();
    expect(service.catalog(owner()).entries.find(entry => entry.row.name === 'developer')?.row.status).toBe('builtin');
  } finally { await pool.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
});
