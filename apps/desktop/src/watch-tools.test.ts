import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createWatcher, type Watcher } from '@flow/watch';
import { defaultPolicy, toolAuthority } from '@flow/mcp';
import { issueStatusWatch, type ToolSubject } from '@flow/shared';
import { observationTools } from './watch-tools';
import { sessionRuns } from './session-runs';

const watchExample = issueStatusWatch('billing', 'PAY-241', 'Done');
const user = 'b'.repeat(64);
const other = 'd'.repeat(64);
let owner: string;
let db: Storage;
let engine: Watcher;
let root: string;
beforeEach(async () => {
  owner = user;
  root = mkdtempSync(join(tmpdir(), 'flow-monitor-'));
  for (const name of ['state', 'backups']) mkdirSync(join(root, name));
  db = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  engine = createWatcher({
    store: db.watches, current: () => owner, limits: () => ({ maximum: 100, days: 14, semantic: true }),
    sensitive: () => false, check: vi.fn(), permitted: () => true, notify: vi.fn(), failed: vi.fn(),
  });
});
afterEach(async () => {
  await engine.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});
function connection(custom: Partial<ToolSubject> = {}) {
  const { tools, apply } = observationTools(engine, () => owner, db, vi.fn());
  const authority = toolAuthority({ operations: () => tools, sensitive: () => false,
    current: ctx => ctx.account === owner, audit: vi.fn(), policy: (role, name) => db.permissions.policy(role, name) ?? defaultPolicy(name) });
  const { lease } = authority.issue({ port: 9000, token: 'f'.repeat(64) }, {
    account: owner, session: randomUUID(), threadId: randomUUID(), role: 'chat', area: 'watch', ...custom,
  });
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const answer = await authority.respond({ session: lease.session, threadId: lease.threadId,
      grantToken: lease.grantToken, ticket: randomUUID(), call: { name, arguments: args } });
    if (answer.type !== 'output') throw new Error('Outside scope');
    return answer.data;
  };
  return { invoke, apply };
}

it('separates chat areas, owners and run-bound grants on all five watch operations', async () => {
  const { invoke } = connection();
  await expect(connection({ area: undefined }).invoke('watch_create', watchExample)).rejects.toThrow();
  const row = await invoke('watch_create', watchExample);
  expect(row).toMatchObject({ status: 'waiting', revision: 1, creator: 'agent' });
  expect(await invoke('watch_list', { source: 'jira' })).toMatchObject({ count: 1 });
  expect((await invoke('watch_get', { id: row.id })).target).toBe('PAY-241');
  expect(await invoke('watch_update', { id: row.id, patch: { revision: 1, repeat: true } })).toMatchObject({ revision: 2 });
  await expect(invoke('watch_update', { id: row.id, patch: { revision: 2, policy: 'allow' } })).rejects.toThrow();
  const job = connection({ area: undefined, runId: randomUUID(), workflowId: 'summary', role: 'analyst' });
  await expect(job.invoke('watch_get', { id: row.id })).rejects.toThrow();
  const linked = await job.invoke('watch_create', watchExample);
  await expect(invoke('watch_cancel', { id: linked.id, revision: 1 })).rejects.toThrow();
  expect((await job.invoke('watch_list', {})).count).toBe(1);
  owner = other;
  await expect(invoke('watch_list', {})).rejects.toThrow();
  await expect(connection().invoke('watch_get', { id: row.id })).rejects.toThrow();
  owner = user;
  expect(await invoke('watch_cancel', { id: row.id, revision: 2 })).toMatchObject({ status: 'cancelled' });
});

it('only installs a draft action after the owner approves the exact request and rechecks revoked rights', async () => {
  const { invoke, apply } = connection();
  const operation = { ...watchExample, onExpiry: 'draft' };
  const result = await invoke('watch_create', operation);
  expect(engine.list(user)).toEqual([]);
  expect(db.watchRequests.list(other)).toEqual([]);
  const [card] = db.watchRequests.list(user);
  expect(card!.id).toEqual(result.cardId);
  const { id, version, digest } = card!;
  const choice = { id, version, digest, decision: 'approve' as const };
  expect(() => db.watchRequests.decide(other, choice, (request, id) => apply(other, request, id))).toThrow();
  expect(db.watchRequests.decide(user, choice, (request, id) => apply(user, request, id)).status).toBe('approved');
  expect(engine.list(user)).toMatchObject([{ id, onExpiry: 'draft' }]);
  expect(apply(user, card!.proposal, id)).toBe(true);
  expect(engine.list(user)).toHaveLength(1);
  expect(() => db.watchRequests.decide(user, choice, (request, id) => apply(user, request, id))).toThrow();
  await invoke('watch_create', { ...watchExample, action: { kind: 'suggest' } });
  const next = db.watchRequests.list(user)[0]!;
  db.permissions.set('chat', 'watch_create', 'deny');
  expect(db.watchRequests.decide(user, { id: next.id, version: next.version, digest: next.digest, decision: 'approve' },
    (request, id) => apply(user, request, id)).status).toBe('expired');
  expect(engine.list(user)).toHaveLength(1);
  await expect(invoke('watch_create', watchExample)).rejects.toThrow();
});

it('keeps the account binding after dispatch and revokes a running watch before a new grant', () => {
  const access = sessionRuns();
  const id = randomUUID();
  const cancel = vi.fn();
  let valid!: () => boolean;
  access.start(id, () => owner === user ? user : undefined, claim => { valid = claim; return id; });
  expect(valid()).toBe(true);
  expect(access.owner(id)).toBe(user);
  owner = other;
  access.revoke(cancel);
  expect(cancel).toHaveBeenCalledWith(id);
  expect(() => access.owner(id)).toThrow();
  owner = user;
  expect(valid()).toBe(false);
  expect(() => access.owner(id)).toThrow();
});
