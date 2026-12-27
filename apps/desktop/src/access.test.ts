import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { decisions, defaultPolicy, toolAuthority, type ToolCatalog } from '@flow/mcp';
import { internalTool, toolRole, type InternalTool, type ToolRole, type ToolSubject } from '@flow/shared';
import { controls } from './access';

let home: string, db: Storage;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-access-'));
  for (const part of ['state', 'backups']) mkdirSync(join(home, part));
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const run = vi.fn(() => ({ ok: true })), ask = vi.fn(() => ({ cardId: randomUUID() }));
const tools: ToolCatalog = Object.fromEntries(internalTool.options.map(name => [name, {
  description: { name, description: 'Test', inputSchema: { type: 'object' as const } }, parse: (args: Record<string, unknown>) => args, run, ask,
}]));
const settings = () => controls(db, tools, () => false, vi.fn());
const rule = (role: ToolRole, name: InternalTool) => settings().read().tools.find(item => item.role === role && item.name === name)!;

it('offers a choice for every right that acts somewhere, and never without a question what cannot be undone', () => {
  const open = (role: ToolRole) => settings().read().tools.filter(item => item.role === role && item.choices.length > 1).map(item => item.name);
  // The rights of «Чат» are those of the one ordinary chat (S8-07); it keeps notes with another tool.
  expect(internalTool.options.filter(name => !open('chat').includes(name))).toEqual(['memory_propose']);
  for (const name of ['workflow_list', 'metrics_query', 'trace_get'] as const) expect(open('assistant'), name).toContain(name);
  for (const role of ['analyst', 'developer', 'reviewer'] as const) {
    for (const name of ['workflow_list', 'workflow_validate', 'execution_list'] as const) expect(open(role), role + name).toContain(name);
    for (const name of ['workflow_create', 'workflow_run', 'execution_stop', 'confirm_action'] as const) expect(open(role), role + name).not.toContain(name);
    // The browser belongs to the browser step and to the check of an interface.
    expect(open(role).includes('browser_read'), role).toBe(role !== 'developer');
  }
  for (const role of toolRole.options) for (const name of decisions) expect(rule(role, name).choices, role + name).not.toContain('allow');
  expect(() => settings().edit({ kind: 'tool', epoch: db.access.epoch(), role: 'chat', name: 'workflow_publish', policy: 'allow' })).toThrow();
});

it('applies a changed right from the next call of a turn that has already begun', async () => {
  const authority = toolAuthority({ operations: () => tools, policy: (role, name) => db.permissions.policy(role, name) ?? defaultPolicy(name),
    audit: vi.fn(), sensitive: () => false, current: () => true });
  const subject: ToolSubject = { session: randomUUID(), threadId: randomUUID(), account: 'a'.repeat(64), role: 'chat', area: 'personal', conversation: randomUUID() };
  const { lease } = authority.issue({ port: 1, token: 'b'.repeat(64) }, subject);
  const call = () => authority.respond({ ticket: randomUUID(), grantToken: lease.grantToken, session: subject.session, threadId: subject.threadId, call: { name: 'watch_create', arguments: {} } });
  const choose = (policy: 'allow' | 'ask' | 'deny') => settings().edit({ kind: 'tool', epoch: db.access.epoch(), role: 'chat', name: 'watch_create', policy });
  expect(await call()).toMatchObject({ type: 'output', data: { ok: true } });
  choose('ask');
  expect(await call()).toMatchObject({ type: 'output', data: { cardId: expect.any(String) } });
  expect(rule('chat', 'watch_create')).toMatchObject({ effective: 'ask', selected: 'ask' });
  choose('deny');
  expect((await call()).type).toBe('refused');
  choose('allow');
  expect(await call()).toMatchObject({ type: 'output', data: { ok: true } });
  expect(run).toHaveBeenCalledTimes(2);
});
