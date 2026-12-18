import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { sourceDigest } from '@flow/config';
import type { ServerCard, ServerDecision } from '@flow/shared';
import { serverTrust, type ServerTrust } from './server-trust';

let home: string, file: string, db: Storage, manager: ServerTrust, user: string;
const digest = sourceDigest('server');
const declared = '[mcp_servers.docs]\ncommand = "flow-search"\nenabled_tools = ["search"]\n[mcp_servers.docs.flow]\nagents = ["chat"]\n';
const unknown = declared.replace('enabled_tools = ["search"]\n', '');
const discover = vi.fn(async () => ['search', 'add_comment']);
function connect(integrity = digest) {
  return serverTrust(home, db, id => id === 1 || id === undefined ? user : undefined, createRedactor(), vi.fn(), { integrity, discover });
}
const review = (card: ServerCard, action: ServerDecision['action'] = 'approve') =>
  manager.handlers['mcp.review']!({ path: card.path, revision: card.revision, digest: card.digest, action, generation: 1 });
const item = () => manager.scan(user).items[0]!;
beforeEach(async () => {
  discover.mockClear();
  user = '1'.repeat(64);
  home = mkdtempSync(join(tmpdir(), 'flow-servers-'));
  for (const path of ['state', 'backups', 'mcp']) mkdirSync(join(home, path));
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  file = join(home, 'mcp/docs.toml');
  writeFileSync(file, declared);
  manager = connect();
});
afterEach(() => { manager.close(); db.close(); rmSync(home, { recursive: true, force: true }); });

it('requires an exact fingerprint, owner and script version and does not start a declared server', async () => {
  const first = item();
  expect(first.status).toBe('pending');
  await review(first);
  expect(item().status).toBe('approved');
  await expect(review(first)).rejects.toThrow();
  user = '2'.repeat(64);
  expect(item().status).toBe('pending');
  user = '1'.repeat(64);
  expect(item().status).toBe('approved');
  manager = connect(sourceDigest('different'));
  expect(item().status).toBe('pending');
  expect(discover).not.toHaveBeenCalled();
});

it('invalidates expansions, argument changes, different secret references and endpoint replacements', async () => {
  for (const change of [
    declared.replace('["search"]', '["search","add_comment"]'),
    declared.replace('command =', 'args = ["--collection","billing"]\ncommand ='),
    '[mcp_servers.docs]\nurl="https://search.invalid/mcp"\nenabled_tools=["search"]\n[mcp_servers.docs.flow]\ntoken="${secret:catalog}"\n',
    '[mcp_servers.docs]\nurl="https://search.invalid/mcp"\nenabled_tools=["search"]\n[mcp_servers.docs.flow]\ntoken="${secret:other}"\n',
    '[mcp_servers.docs]\nurl="https://catalog.invalid/mcp"\nenabled_tools=["search"]\n',
  ]) {
    const previous = item();
    await review(previous);
    const trusted = item();
    writeFileSync(file, change);
    await expect(review(trusted, 'revoke')).rejects.toThrow();
    expect(item().status).toBe('pending');
  }
  writeFileSync(file, declared.replace('flow-search', 'sh'));
  expect(item().status).toBe('unsupported');
  await expect(review(item())).rejects.toThrow();
  expect(discover).not.toHaveBeenCalled();
});

it('rejects invalid files, renames, links and a duplicated identity without leaking contents', async () => {
  await review(item());
  writeFileSync(file, '[mcp_servers.docs]\nurl="do-not-echo');
  const failure = manager.scan(user);
  expect(failure.errors).toMatchObject([{ retained: true, path: 'mcp/docs.toml', line: 2 }]);
  expect(JSON.stringify(failure)).not.toContain('do-not-echo');
  writeFileSync(file, declared);
  expect(item().status).toBe('pending');
  await review(item());
  const next = join(home, 'mcp/other.toml');
  renameSync(file, next);
  expect(item().status).toBe('pending');
  if (process.platform !== 'win32') {
    symlinkSync(next, file);
    expect(manager.scan(user).errors[0]?.path).toBe('mcp/docs.toml');
    rmSync(file);
  }
  writeFileSync(file, declared);
  expect(manager.scan(user).items).toEqual([]);
  expect(manager.scan(user).errors).toHaveLength(2);
});

it('discovers unknown capabilities only by consent, then requires a separate decision and rechecks the file', async () => {
  writeFileSync(file, unknown);
  const first = item();
  expect(first.status).toBe('unknown');
  await expect(review(first)).rejects.toThrow();
  expect(discover).not.toHaveBeenCalled();
  await review(first, 'discover');
  expect(discover).toHaveBeenCalledOnce();
  expect(item()).toMatchObject({ status: 'pending', tools: ['search', 'add_comment'] });
  await expect(review(first)).rejects.toThrow();
  await review(item());
  await review(item(), 'revoke');
  expect(item().status).toBe('revoked');
  writeFileSync(file, unknown.replace('chat', 'reviewer'));
  discover.mockImplementationOnce(async () => { writeFileSync(file, declared); return ['search']; });
  await expect(review(item(), 'discover')).rejects.toThrow();
  expect(item().status).toBe('pending');
});

it('spends discovery consent before I/O, even after a failed request', async () => {
  writeFileSync(file, unknown);
  const original = item();
  discover.mockRejectedValueOnce(new Error('offline'));
  await expect(review(original, 'discover')).rejects.toThrow();
  await expect(review(original, 'discover')).rejects.toThrow();
  expect(discover).toHaveBeenCalledOnce();
  expect(item().revision).toBeGreaterThan(original.revision);
  await review(item(), 'discover');
  expect(item().status).toBe('pending');
});


it('refuses a substituted profile root and revokes the previous approval', async () => {
  await review(item());
  const other = mkdtempSync(join(tmpdir(), 'flow-foreign-'));
  mkdirSync(join(other, 'mcp'));
  writeFileSync(join(other, 'mcp/docs.toml'), declared.replace('docs', 'foreign'));
  const saved = home + '-saved';
  renameSync(home, saved);
  try {
    symlinkSync(other, home, process.platform === 'win32' ? 'junction' : 'dir');
    const result = manager.scan(user);
    expect(result.items).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('foreign');
  } finally {
    rmSync(home, { force: true });
    renameSync(saved, home);
    rmSync(other, { recursive: true, force: true });
  }
  expect(item().status).toBe('pending');
});


it('aborts discovery on session loss, allowing the new owner to start a separate inspection', async () => {
  writeFileSync(file, unknown);
  let signal!: AbortSignal;
  let release!: () => void;
  manager = serverTrust(home, db, () => user, createRedactor(), vi.fn(), { integrity: digest,
    async discover(_server, active) {
      if (!signal) {
        signal = active;
        await new Promise<void>(resolve => { release = resolve; });
      }
      return ['search'];
    },
  });
  const first = review(item(), 'discover');
  user = '2'.repeat(64);
  manager.cancel();
  expect(signal.aborted).toBe(true);
  await review(item(), 'discover');
  release();
  await expect(first).rejects.toThrow();
  expect(item().status).toBe('pending');
});

it('rechecks script identity before acting on a visible snapshot', async () => {
  const connector = { integrity: digest, discover };
  manager = serverTrust(home, db, () => user, createRedactor(), vi.fn(), connector);
  const first = item();
  connector.integrity = sourceDigest('replacement');
  await expect(review(first)).rejects.toThrow();
  expect(item().status).toBe('pending');
});


it('revokes in-flight calls before the gateway can dispatch a delayed tools/call', async () => {
  let release!: () => void;
  let signal!: AbortSignal;
  const called = vi.fn();
  manager = serverTrust(home, db, () => user, createRedactor(), vi.fn(), { integrity: digest, discover,
    async invoke(_card, _action, active, check) {
      signal = active;
      await new Promise<void>(resume => { release = resume; });
      active.throwIfAborted();
      check();
      called();
      return { result: 'ok' };
    },
  });
  await review(item());
  const approved = item();
  const request = manager.invoke(user, approved, { name: 'search', arguments: { query: 'PAY' } }, new AbortController().signal, () => {});
  await review(approved, 'revoke');
  expect(signal.aborted).toBe(true);
  release();
  await expect(request).rejects.toThrow();
  expect(called).not.toHaveBeenCalled();
});

it('keeps repository overrides ahead of global aliases at the server limit', () => {
  for (let i = 0; i < 63; i++) writeFileSync(join(home, 'mcp/s' + i + '.toml'), declared.replaceAll('docs', 's' + i));
  const repo = { name: 'docs', path: 'repo/catalog-api/mcp/docs.toml',
    origin: { kind: 'repo' as const, key: 'catalog-api' }, fingerprint: digest,
    value: { url: 'https://catalog.invalid/mcp', enabled_tools: ['search'], flow: { agents: ['analyst'] } } };
  const instance = serverTrust(home, db, () => user, createRedactor(), vi.fn(), { integrity: digest, discover },
    { servers: () => ({ entries: [repo], errors: [] }) });
  try {
    const { items, errors } = instance.scan(user);
    expect(items).toHaveLength(64);
    expect(items[0]).toMatchObject({ path: repo.path, server: { projects: ['catalog-api'] } });
    expect(errors).toHaveLength(1);
  } finally { instance.close(); }
});
