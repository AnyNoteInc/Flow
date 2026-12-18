import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { serverIntegrity, toolAuthority, type ToolAudit } from '@flow/mcp';
import { summaryGraph, toolAlias, type EditExternalPermission, type ToolCard, type ToolSubject } from '@flow/shared';
import { externalTools, type ExternalTools } from './tool-access';
import { serverTrust, type ServerTrust } from './server-trust';
import { workflowCatalog } from './workflow-catalog';
import { localProject } from './access';

const demo = '[mcp_servers.docs]\ncommand="flow-search"\nenabled_tools=["search","add_comment"]\n[mcp_servers.docs.flow]\nagents=["analyst","chat"]\n';
let home: string, path: string, owner: string, db: Storage, handler: ExternalTools, servers: ServerTrust;
let time = Date.now();
const call = vi.fn(async () => ({ ok: true }));
let authority: ReturnType<typeof toolAuthority>;
const reviewed = vi.fn();
const events: ToolAudit[] = [];
const generation = 7;
const session = randomUUID();
const search = { query: 'PAY-241' };
const comment = { target: 'PAY-241', text: 'Проверить повторную оплату' };

async function approve() {
  const { path, revision, digest } = servers.scan(owner).items[0]!;
  await servers.handlers['mcp.review']!({ path, revision, digest, generation, action: 'approve' });
}
function connect(scope: Partial<ToolSubject> = {}) {
  const subject = { threadId: randomUUID(), session, account: owner, role: 'chat' as const, ...scope };
  const issued = authority.issue({ port: 7300, token: '1'.repeat(64) }, subject);
  const frame = (name?: string, args?: Record<string, unknown>) => authority.respond({
    session, threadId: subject.threadId, grantToken: issued.lease.grantToken, ticket: randomUUID(),
    call: name ? { name: toolAlias('docs', name), arguments: args ?? {} } : undefined,
  });
  return { frame, release: issued.release, subject };
}
async function policy(tool: string, change: EditExternalPermission['change']) {
  const { epoch, entries } = await handler.handlers['mcp.permissions']!({ generation });
  const { role, name, path, revision, digest } = entries.find(entry => entry.role === 'chat' && entry.tool === tool)!;
  return handler.handlers['mcp.setPermission']!({ generation, epoch, tool, role, name, path, revision, digest, change });
}
const cards = () => handler.handlers['inbox.tools']!({ generation });
const decide = ({ id, version, digest }: ToolCard, decision: 'approve' | 'reject' = 'approve') =>
  handler.handlers['inbox.decideTool']!({ generation, id, version, digest, decision });

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-tool-rights-'));
  for (const name of ['state', 'backups', 'workflows', 'mcp']) mkdirSync(join(home, name));
  path = join(home, 'mcp/docs.toml');
  writeFileSync(path, demo);
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  owner = 'b'.repeat(64);
  const redactor = createRedactor();
  redactor.protect('protected-control');
  call.mockClear(); reviewed.mockClear();
  events.length = 0;
  const actor = (id?: number) => !id || id === generation ? owner : undefined;
  const current = (subject: ToolSubject) => subject.account === owner && subject.session === session;
  servers = serverTrust(home, db, actor, redactor, () => authority.refresh(),
    { integrity: serverIntegrity, discover: async () => [], invoke: call });
  handler = externalTools({ reviewed, home, db, redactor, current, owner: actor, servers, now: () => time, changed: vi.fn(),
    permissionsChanged: () => authority.refresh() });
  authority = toolAuthority({ operations: () => ({}), external: handler.operations, isolated: () => true,
    policy: () => 'deny', sensitive: redactor.containsSecret, now: () => time, current,
    audit: entry => { db.permissions.audit(entry); events.push(entry); } });
  await approve();
});
afterEach(() => {
  authority.clear(); handler.close(); servers.close();
  db.close(); rmSync(home, { recursive: true, force: true });
});

it('enforces role, active step, project and domain without querying a peer on denied paths', async () => {
  const id = 'daily';
  writeFileSync(path, demo + 'projects=["billing-api"]\nworkflows=["daily"]\n');
  await approve();
  const graph = summaryGraph(id, 'billing-api', 'billing');
  const catalog = workflowCatalog(home, db.graphs, createRedactor());
  const item = catalog.save({ graph, expected: null });
  const version = { revision: item.revision, digest: item.digest };
  db.graphs.apply(id, version, 'active');
  const { run } = db.runs.enqueue(id, { source: 'manual', time: new Date().toISOString(),
    title: 'Сводка', key: randomUUID(), project: 'billing-api' }, 0, version);
  db.runs.claim(1, [id]);
  const target = { workflowId: id, runId: run.id, role: 'analyst' as const };
  expect(await connect().frame('search', search)).toMatchObject({ type: 'refused' });
  expect(await connect(target).frame('search', search)).toMatchObject({ type: 'refused' });
  db.runs.begin(run.id, 'agent', 'analyst');
  expect(await connect({ ...target, role: 'reviewer' }).frame()).toMatchObject({ tools: [] });
  expect(await connect({ ...target, workflowId: 'other' }).frame()).toMatchObject({ tools: [] });
  const allowed = connect(target);
  expect(await allowed.frame('search', search)).toMatchObject({ type: 'output' });
  await policy('search', { kind: 'domain', policy: 'deny' });
  expect(await allowed.frame('search', search)).toMatchObject({ type: 'refused' });
  await policy('search', { kind: 'domain', policy: 'allow' });
  expect(await allowed.frame('search', search)).toMatchObject({ type: 'refused' });
  db.access.change({ kind: 'repo', epoch: db.access.epoch(), enabled: false }, localProject);
  expect(await connect(target).frame('search', search)).toMatchObject({ type: 'refused' });
  expect(call).toHaveBeenCalledOnce();
});

it('runs exactly the reviewed recipient and text once and records matching audit and log events', async () => {
  await expect(policy('add_comment', { kind: 'policy', policy: 'allow' })).rejects.toThrow();
  const { frame, subject } = connect();
  expect(await frame('add_comment', { ...comment, role: 'chat' })).toMatchObject({ type: 'refused' });
  expect(await frame('add_comment', { ...comment, target: 'CAT-17' })).toMatchObject({ type: 'refused' });
  expect(await frame('add_comment', { ...comment, text: 'protected-control' })).toMatchObject({ type: 'refused' });
  const result = frame('add_comment', comment);
  const [card] = await cards();
  expect(card?.toolRequest.input).toEqual(comment);
  expect(call).not.toHaveBeenCalled();
  expect(() => decide({ ...card!, digest: 'f'.repeat(64) })).toThrow();
  card!.toolRequest.input.text = 'Edited in the view';
  await decide(card!);
  expect(() => decide(card!)).toThrow();
  expect(await result).toMatchObject({ type: 'output' });
  expect(call).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledWith(expect.anything(), { name: 'add_comment', arguments: comment }, expect.anything(), expect.anything());
  const audit = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try {
    const rows = audit.prepare("SELECT action,fields FROM audit_log WHERE actor='thread' AND action LIKE 'mcp.%' ORDER BY id").all() as { action: string; fields: string }[];
    expect(reviewed).toHaveBeenCalledWith(expect.objectContaining({ id: card!.id, threadId: subject.threadId }), 'approved');
    expect(audit.prepare("SELECT target FROM audit_log WHERE action='mcp.review.approved'").pluck().get()).toBe(card!.id);
    expect(rows.map(row => row.action)).toEqual(events.map(event => 'mcp.' + event.status));
    expect(rows.every(row => JSON.parse(row.fields)[0] === subject.threadId)).toBe(true);
    expect(audit.prepare('SELECT digest FROM approvals WHERE item_id=?').pluck().get(card!.id)).toBe(card!.digest);
    expect(JSON.stringify(audit.prepare('SELECT * FROM inbox_items').all())).not.toContain(comment.text);
  } finally { audit.close(); }
});

it('expires pending requests on edits, owner changes, timeout, grant loss, reject and policy revocation', async () => {
  await policy('search', { kind: 'policy', policy: 'ask' });
  for (const flag of ['reject', 'elapsed', 'disconnect', 'changed', 'owner', 'deny']) {
    const { frame } = connect();
    const result = frame('search', search);
    const [card] = await cards();
    expect(card).toBeDefined();
    if (flag === 'reject') await decide(card!, 'reject');
    if (flag === 'elapsed') time += 61_000;
    if (flag === 'disconnect') authority.clear();
    if (flag === 'changed') writeFileSync(path, demo.replace('flow-search', 'replaced'));
    if (flag === 'owner') owner = 'c'.repeat(64);
    if (flag === 'deny') await policy('search', { kind: 'policy', policy: 'deny' });
    expect(() => decide(card!)).toThrow();
    handler.refresh();
    expect(await result).toMatchObject({ type: 'refused' });
    expect(await cards()).toEqual([]);
    if (flag === 'owner') owner = 'b'.repeat(64);
    if (flag === 'changed') { writeFileSync(path, demo); await approve(); }
  }
  expect(call).not.toHaveBeenCalled();
  expect(events.some(entry => entry.status === 'cancelled')).toBe(true);
});


it('applies a stricter domain policy and rechecks the deadline after the user accepts', async () => {
  const updated = await policy('search', { kind: 'domain', policy: 'ask' });
  expect(updated.entries.find(item => item.role === 'chat' && item.tool === 'search')).toMatchObject({ selected: 'allow', effective: 'ask' });
  const { frame } = connect();
  const result = frame('search', search);
  const [card] = await cards();
  time += 59_000;
  decide(card!);
  time += 2000;
  expect(await result).toMatchObject({ type: 'refused' });
  expect(call).not.toHaveBeenCalled();
  const denied = await policy('search', { kind: 'policy', policy: 'deny' });
  expect(denied.entries.find(item => item.role === 'chat' && item.tool === 'search')).toMatchObject({ effective: 'deny' });
});

it('does not confirm a decision to either side when the SQLite write fails', async () => {
  const result = connect().frame('add_comment', comment);
  const [card] = await cards();
  const write = vi.spyOn(db.toolActions, 'decide').mockImplementationOnce(() => { throw new Error('Write failed'); });
  expect(() => decide(card!)).toThrow('Decision not saved');
  expect(await result).toMatchObject({ type: 'refused' });
  expect(call).not.toHaveBeenCalled();
  write.mockRestore();
  const actor = () => owner;
  const reopen = () => externalTools({ reviewed, home, db, servers, owner: actor, current: () => true, redactor: createRedactor(),
    changed: vi.fn(), permissionsChanged: vi.fn() }).close();
  reopen(); reopen();
  expect(reviewed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: card!.id, threadId: card!.toolRequest.threadId }), 'expired');
  const audit = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try {
    const rows = audit.prepare("SELECT fields FROM audit_log WHERE action='mcp.review.expired'").pluck().all();
    expect(rows).toEqual([JSON.stringify([card!.toolRequest.threadId, 'chat', null, card!.digest])]);
    expect(JSON.stringify(audit.prepare('SELECT * FROM inbox_items').all())).not.toContain(comment.text);
  } finally { audit.close(); }
  expect(() => decide(card!)).toThrow();
});

it('never sends a recorded billing query to a catalog server with the same alias', async () => {
  for (const variant of ['command="flow-search"\nargs=["--collection","catalog"]', 'url="https://catalog.invalid/mcp"']) {
    writeFileSync(path, demo.replace('command="flow-search"', variant));
    await approve();
    const policy = await handler.handlers['mcp.permissions']!({ generation });
    expect(policy.entries.every(row => row.exampleTarget === 'CAT-17')).toBe(true);
    expect(await connect().frame('search', search)).toMatchObject({ type: 'refused' });
    expect(await connect().frame('add_comment', comment)).toMatchObject({ type: 'refused' });
    expect(await cards()).toEqual([]);
  }
  expect(call).not.toHaveBeenCalled();
});

it('isolates policies for two origins sharing one alias and preserves older prohibitions', async () => {
  const name = toolAlias('docs', 'search');
  db.toolActions.set(owner, db.access.epoch(), name, 'deny', 'analyst');
  expect(db.toolActions.policy(owner, name, 'analyst', 'mcp/docs.toml')).toBe('deny');
  db.toolActions.set(owner, db.access.epoch(), name, 'allow', 'analyst', 'repo/catalog-api/mcp/docs.toml');
  expect(db.toolActions.policy(owner, name, 'analyst', 'repo/catalog-api/mcp/docs.toml')).toBe('allow');
  expect(db.toolActions.policy(owner, name, 'analyst', 'mcp/docs.toml')).toBe('deny');
  db.toolActions.set(owner, db.access.epoch(), name, 'ask', 'analyst', 'mcp/docs.toml');
  expect(db.toolActions.policy(owner, name, 'analyst', 'mcp/docs.toml')).toBe('ask');
  expect(db.toolActions.policy(owner, name, 'analyst', 'repo/catalog-api/mcp/docs.toml')).toBe('allow');
});

it('exports different role policies and one shared domain restriction across identical project aliases', async () => {
  const { portableSnapshot } = await import('./settings-transfer');
  const user = servers.scan(owner).items[0]!;
  const project = { ...user, path: 'repo/catalog-api/mcp/docs.toml', server: { ...user.server,
    origin: { kind: 'repo' as const, key: 'catalog-api' }, roles: [...user.server.roles, 'analyst' as const] } };
  const scan = vi.spyOn(servers, 'scan').mockReturnValue({ items: [user, project], errors: [] });
  try {
    const name = toolAlias('docs', 'search');
    db.toolActions.set(owner, db.access.epoch(), name, 'deny', 'analyst', user.path);
    db.toolActions.set(owner, db.access.epoch(), name, 'ask', 'analyst', project.path);
    db.toolActions.set(owner, db.access.epoch(), 'stdio/flow-search', 'deny');
    db.memory(owner).claim();
    const rules = portableSnapshot(db, owner, handler).permissions.external;
    const relevant = rules.filter(row => row.name === name && row.role === 'analyst');
    expect(relevant).toHaveLength(2);
    expect(relevant.find(row => row.origin.kind === 'user')?.policy).toBe('deny');
    expect(relevant.find(row => row.origin.kind === 'repo')?.policy).toBe('ask');
    expect(rules.every(row => row.domain === 'deny' && row.endpoint === 'stdio/flow-search')).toBe(true);
    expect(JSON.stringify(rules)).not.toContain('.toml');
  } finally { scan.mockRestore(); }
});

it('keeps source and domain restrictions after revocation without exporting grants or approval metadata', async () => {
  const card = servers.scan(owner).items[0]!;
  const name = toolAlias('docs', 'search');
  db.toolActions.set(owner, db.access.epoch(), name, 'deny', 'analyst', card.path);
  db.toolActions.set(owner, db.access.epoch(), name, 'allow', 'chat', card.path);
  db.toolActions.set(owner, db.access.epoch(), 'stdio/flow-search', 'deny');
  const { path, digest, revision } = card;
  const original = handler.policies(owner);
  await servers.handlers['mcp.review']!({ path, digest, revision, generation, action: 'revoke' });
  const result = handler.policies(owner);
  expect(result).toEqual(original);
  expect(result.find(row => row.role === 'analyst' && row.name === name)).toMatchObject({ domain: 'deny', policy: 'deny' });
  expect(JSON.stringify(result)).not.toMatch(/allow|approved|digest|revision|toml/);
});
