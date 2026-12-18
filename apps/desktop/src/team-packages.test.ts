import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRedactor } from '@flow/logging';
import { openStorage } from '@flow/db';
import { expect, it, vi } from 'vitest';
import { teamPackages } from './team-packages';

it('accepts reference-only credentials but checks decoded declarations and rechecks prior names for new protected values', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-package-check-'));
  const owner = '9'.repeat(64);
  const redactor = createRedactor();
  const name = 'shared-examples';
  for (const dir of ['state', 'backups', 'workflows', 'mcp', 'packages/' + name + '/mcp']) mkdirSync(join(home, dir), { recursive: true });
  const file = join(home, 'packages', name, 'mcp/example.toml');
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  try {
    const service = teamPackages(home, db, () => owner, redactor, vi.fn(), vi.fn());
    writeFileSync(file, '[mcp_servers.docs]\nurl="https://search.invalid/mcp"\n[mcp_servers.docs.flow]\ntoken="${secret:flow-demo}"\n');
    const first = service.view(owner);
    expect(first.errors).toEqual([]);
    expect(first.teams[0]?.items).toMatchObject([{ name: 'docs' }]);
    const { revision, digest } = first.teams[0]!;
    await service.handlers['packages.decide']!({ generation: 0, name, digest, revision, decision: 'approve' });
    expect(service.servers(owner).entries).toHaveLength(1);
    const folders: string[] = [];
    for (let i = 0; i < 24; i++) {
      folders.push(join(home, 'packages/p' + i));
      mkdirSync(folders[i]!);
    }
    expect(service.servers(owner).entries).toEqual([]);
    expect(service.view(owner).teams[0]?.active).toEqual(digest);
    for (const folder of folders) rmSync(folder, { recursive: true });
    expect(service.servers(owner).entries).toHaveLength(1);
    redactor.protect('samplemarker');
    writeFileSync(file, '[mcp_servers."sample\\u006darker"]\ncommand="flow-search"\n');
    const damaged = service.view(owner);
    expect(JSON.stringify(damaged)).not.toContain('samplemarker');
    expect(damaged.teams[0]).toMatchObject({ damaged: true, active: digest, items: [] });
    redactor.protect(name);
    expect(JSON.stringify(service.view(owner))).not.toContain(name);
    expect(service.servers(owner).entries).toEqual([]);
    expect(() => service.view('e'.repeat(64))).toThrow();
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});
