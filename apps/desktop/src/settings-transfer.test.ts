import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferFile } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { defaultProcessMemory, paymentRuleFor, requests } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localProject } from './access';
import { examples } from './repositories';
import { portableSnapshot, settingsTransfer } from './settings-transfer';

let db: Storage, home: string, path: string;
const owner = 'a'.repeat(64);
const session = randomUUID();
const account = { owner: () => owner, sessionId: () => session };
const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-transfer-'));
  path = join(home, 'flow.export.toml');
  for (const part of ['state', 'backups', 'memory', 'mcp']) mkdirSync(join(home, part));
  db = await openStorage(home, { mode: 'replay', migrationsFolder });
  db.memory(owner).claim();
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { force: true, recursive: true }); });
function seed() {
  db.setSettings('general', { layout: 'compact', theme: 'dark', notifications: false });
  db.setSettings('data', { workspace: 'workspace-alt', runRetentionDays: 17 });
  db.setSettings('codex', { slots: 3 });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: ['repo', 'agent'] });
  db.access.change({ kind: 'source', epoch: db.access.epoch(),
    connection: { source: 'sentry', enabled: true, useReference: true, minutes: 3 } }, localProject);
  db.permissions.set('chat', 'workflow_list', 'deny');
  db.routing.save({ ...paymentRuleFor('billing'), revision: 0, contains: 'Не разглашать эту фразу' });
  const { id, remote, links } = examples[0]!;
  db.repos.save({ id, remote, source: 'clone', links, enabled: true, defaultBranch: 'main', perimeter: true,
    agents: ['reviewer', 'developer'], workflows: ['sentry-fix'], setup: 'pnpm install', test: 'pnpm test' }, null, db.access.epoch());
  writeFileSync(join(home, 'memory/user.md'), 'Личная заметка');
  writeFileSync(join(home, 'mcp/docs.toml'), 'Содержимое сервера');
}

it('writes stable portable values and named references with no session details, approval or free text', async () => {
  seed();
  const redactor = createRedactor();
  redactor.protect('Не разглашать эту фразу');
  const external = { policies: () => [{ origin: { kind: 'user' as const }, endpoint: 'stdio/flow-search', role: 'chat' as const, name: 'ext_docs__search', policy: 'deny' as const, domain: 'ask' as const }] };
  const save = settingsTransfer({ home, db, account, redactor, external }).handlers['settings.export']!;
  expect(requests['settings.export'].args.safeParse(['elsewhere'])).toEqual(expect.objectContaining({ success: false }));
  expect(await save()).toBe('flow.export.toml');
  const first = readFileSync(path, 'utf8');
  expect(first).toContain('[repos.catalog-api]');
  expect(first).toContain('${secret:sentry}');
  for (const text of [session, owner, home, 'workspace-alt', 'Личная заметка', 'Содержимое сервера', 'Не разглашать',
    'activation', 'revision', 'threadId', 'approved', 'digest', 'credentials', 'trust'])
    expect(first).not.toContain(text);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(transferFile(home, redactor.containsSecret).read().value).toMatchObject({
    format: 1, general: { layout: 'compact', theme: 'dark' }, data: { runRetentionDays: 17 }, codex: { slots: 3 },
    processes: { automatic: ['agent', 'repo'] },
    permissions: { tools: [{ role: 'chat', name: 'workflow_list', policy: 'deny' }], external: external.policies() },
    repos: { 'catalog-api': { links: { sentry_project: 'catalog' }, default_branch: 'main', test: 'pnpm test' } },
    rules: [{ requires_filter: true, enabled: false, project: 'billing' }],
  });
  db.memory(owner).configure({ ...defaultProcessMemory, automatic: ['agent', 'repo'] });
  await save();
  expect(readFileSync(path, 'utf8')).toBe(first);
});

it('keeps the previous file intact when serialization or filesystem validation fails', () => {
  const redactor = createRedactor();
  const file = transferFile(home, redactor.containsSecret);
  file.write(portableSnapshot(db, owner));
  const first = readFileSync(path);
  seed();
  const value = portableSnapshot(db, owner);
  redactor.protect('catalog-dev');
  expect(() => file.write(value)).toThrow();
  expect(readFileSync(path)).toEqual(first);
  expect(readdirSync(home).some(name => name.endsWith('.tmp'))).toBe(false);
  expect(() => transferFile(home, () => false).write({ ...value, format: 2 as 1 })).toThrow();
  expect(readFileSync(path)).toEqual(first);
  for (const link of [linkSync, symlinkSync]) {
    const target = join(home, 'state', randomUUID());
    writeFileSync(target, first);
    rmSync(path);
    link(target, path);
    expect(() => file.read()).toThrow();
    expect(() => transferFile(home, () => false).write(value)).toThrow();
    expect(readFileSync(target)).toEqual(first);
  }
});

it('refuses missing sessions, unrelated profiles, unrecognized settings and changed roots', () => {
  const redactor = createRedactor();
  for (const identity of [{ ...account, sessionId: () => undefined }, { ...account, owner: () => 'b'.repeat(64) }])
    expect(() => settingsTransfer({ home, db, account: identity, redactor }).handlers['settings.export']!()).toThrow();
  const value = portableSnapshot(db, owner);
  const file = transferFile(home, redactor.containsSecret);
  writeFileSync(path, 'format = 99\n');
  expect(() => file.write(value)).toThrow();
  expect(readFileSync(path, 'utf8')).toBe('format = 99\n');
  const dir = join(home, 'mcp');
  const other = transferFile(dir, redactor.containsSecret);
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  expect(() => other.write(value)).toThrow();
});

it('does not replace a snapshot if the core cannot audit the prepared export', () => {
  const save = settingsTransfer({ home, db, account, redactor: createRedactor() }).handlers['settings.export']!;
  save();
  const previous = readFileSync(path);
  db.setSettings('general', { theme: 'dark' });
  vi.spyOn(db, 'trackSetting').mockImplementationOnce(() => { throw new Error('Write failed'); });
  expect(save).toThrow();
  expect(readFileSync(path)).toEqual(previous);
  expect(readdirSync(home).filter(item => item.endsWith('.tmp'))).toEqual([]);
});

it('does not create the temporary snapshot in a substituted parent directory', () => {
  const candidate = join(home, 'mcp');
  const neighbour = join(home, 'memory');
  let swapped = false;
  const file = transferFile(candidate, () => {
    if (!swapped) {
      swapped = true;
      renameSync(candidate, join(home, 'original'));
      symlinkSync(neighbour, candidate, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return false;
  });
  expect(() => file.write(portableSnapshot(db, owner))).toThrow();
  expect(swapped).toBe(true);
  expect(readdirSync(neighbour)).toEqual([]);
});

it('keeps a concurrent human edit between preparation and atomic replacement', () => {
  const file = transferFile(home, createRedactor().containsSecret);
  const snapshot = portableSnapshot(db, owner);
  file.write(snapshot);
  const edited = readFileSync(path, 'utf8') + '# Сохранить ручную правку.\n';
  expect(() => file.write(snapshot, () => writeFileSync(path, edited))).toThrow();
  expect(readFileSync(path, 'utf8')).toBe(edited);
  expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([]);
});
