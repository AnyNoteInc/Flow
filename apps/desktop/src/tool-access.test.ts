import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import type { Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { toolAuthority, type ToolAudit } from '@flow/mcp';
import { summaryGraph, toolAlias, type EditExternalPermission, type ToolCard, type ToolSubject } from '@flow/shared';
import { localProject } from './access';
import { httpServer, programFile, serverFixture, testTools, type ServerFixture } from './mcp-fixture';
import type { McpServers } from './mcp-servers';
import { externalTools, type ExternalTools } from './tool-access';
import { workflowCatalog } from './workflow-catalog';

const flow = 'enabled_tools=["search","add_comment"]\n[mcp_servers.docs.flow]\nagents=["analyst","chat"]\n';
const demo = programFile('docs') + flow;
let app: ServerFixture, home: string, db: Storage, handler: ExternalTools, call: MockInstance<McpServers['call']>;
let time = Date.now();
let authority: ReturnType<typeof toolAuthority>;
const reviewed = vi.fn();
const events: ToolAudit[] = [];
const generation = 7;
const session = randomUUID();
const search = { query: 'PAY-241' };
const comment = { target: 'PAY-241', text: 'Проверить повторную оплату' };

async function approve() {
  expect(await app.act('connect')).toMatchObject({ ok: true });
}
function connect(scope: Partial<ToolSubject> = {}, server = 'docs') {
  const subject = { threadId: randomUUID(), session, account: app.user(), role: 'chat' as const, ...scope };
  const issued = authority.issue({ port: 7300, token: '1'.repeat(64) }, subject);
  const frame = (name?: string, args?: Record<string, unknown>) => authority.respond({
    session, threadId: subject.threadId, grantToken: issued.lease.grantToken, ticket: randomUUID(),
    call: name ? { name: toolAlias(server, name), arguments: args ?? {} } : undefined,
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

async function open(mode?: 'replay' | 'live') {
  app = await serverFixture({ mode });
  ({ home, db } = app);
  app.redactor.protect('protected-control');
  app.write(demo);
  await approve();
  call = vi.spyOn(app.servers, 'call');
  const current = (subject: ToolSubject) => subject.account === app.state.user && subject.session === session;
  handler = externalTools({ reviewed, home, db, redactor: app.redactor, current, servers: app.servers, now: () => time, changed: vi.fn(),
    owner: id => !id || id === generation ? app.state.user : undefined, permissionsChanged: () => authority.refresh() });
  authority = toolAuthority({ operations: () => ({}), external: handler.operations, isolated: () => true,
    policy: () => 'deny', sensitive: app.redactor.containsSecret, now: () => time, current,
    audit: entry => { db.permissions.audit(entry); events.push(entry); } });
}
async function shut() {
  authority.clear(); handler.close();
  await app.close();
}
beforeEach(async () => {
  reviewed.mockClear();
  events.length = 0;
  await open();
});
afterEach(shut);

it('enforces role, active step, project and domain without querying a peer on denied paths', async () => {
  const id = 'daily';
  app.write(demo + 'projects=["billing-api"]\nworkflows=["daily"]\n');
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
  expect(call).toHaveBeenCalledWith(app.user(), expect.anything(), expect.objectContaining({ wire: 'add_comment' }), comment, expect.anything());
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
    if (flag === 'changed') { app.write(programFile('docs', '--collection', 'catalog') + flow); app.servers.refresh(); }
    if (flag === 'owner') app.state.user = 'c'.repeat(64);
    if (flag === 'deny') await policy('search', { kind: 'policy', policy: 'deny' });
    expect(() => decide(card!)).toThrow();
    handler.refresh();
    expect(await result).toMatchObject({ type: 'refused' });
    expect(await cards()).toEqual([]);
    if (flag === 'owner') app.state.user = 'a'.repeat(64);
    if (flag === 'changed') { app.write(demo); await approve(); }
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
  const reopen = () => externalTools({ reviewed, home, db, servers: app.servers, owner: app.user, current: () => true, redactor: createRedactor(),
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

it('gives a live chat the tools it may use at once, with their own parameters, and none that would wait for a person', async () => {
  await shut();
  await open('live');
  app.write(programFile('Трекер'), 'tracker.toml');
  expect(await app.act('connect', {}, app.card('mcp/tracker.toml'))).toMatchObject({ ok: true });
  const { name } = app.card('mcp/tracker.toml');
  const names = async (scope: Partial<ToolSubject>) => ((await connect(scope).frame()) as { tools: { name: string }[] }).tools.map(tool => tool.name).sort();
  expect(await names({ area: 'personal' })).toEqual([toolAlias('docs', 'search'), toolAlias(name, 'search')].sort());
  const { tools } = await connect({ area: 'personal' }).frame() as { tools: { description: string; inputSchema: object }[] };
  expect(tools[0]).toMatchObject({ description: 'Сервер «docs». Поиск учебного обращения', inputSchema: (testTools[0] as { inputSchema: object }).inputSchema });
  // The assistant of the process editor and a chat about processes have tools of their own.
  expect(await names({})).toEqual([]);
  expect(await connect({ area: 'personal' }).frame('search', search)).toMatchObject({ type: 'output', data: { untrustedText: expect.stringContaining('PAY-241') } });
  expect(await connect({ area: 'personal' }).frame('add_comment', comment)).toMatchObject({ type: 'refused' });
  // The person lets a tool that says nothing about itself work without questions.
  const { epoch, entries } = await handler.handlers['mcp.permissions']!({ generation });
  const { role, path, revision, digest, tool, name: alias, selected } = entries.find(entry => entry.role === 'chat' && entry.tool === 'get_issue')!;
  expect(selected).toBe('ask');
  await handler.handlers['mcp.setPermission']!({ generation, epoch, tool, role, name: alias, path, revision, digest, change: { kind: 'policy', policy: 'allow' } });
  expect(await names({ area: 'personal' })).toContain(alias);
  expect(await connect({ area: 'personal' }, name).frame('get_issue', { issueKey: 'PAY-241' })).toMatchObject({ type: 'output' });
  expect(await cards()).toEqual([]);
});

it('leaves room for every server when one has hundreds of tools', async () => {
  const about = 'Очень подробное описание. '.repeat(40);
  const many = await httpServer({ tools: Array.from({ length: 400 }, (_, index) => ({ name: 'read_' + index, description: about, annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: about } } } })) });
  try {
    app.write(`[mcp_servers.wide]\nurl = "${many.url}"\n`, 'wide.toml');
    expect(await app.act('connect', {}, app.card('mcp/wide.toml'))).toMatchObject({ ok: true });
    const { tools } = await connect().frame() as { tools: { name: string; description: string }[] };
    expect(tools).toHaveLength(256);
    expect(tools.some(tool => tool.name === toolAlias('docs', 'search'))).toBe(true);
    expect(JSON.stringify(tools).length).toBeLessThan(200_000);
  } finally { await many.close(); }
});

it('isolates policies for two origins sharing one alias and preserves older prohibitions', async () => {
  const name = toolAlias('docs', 'search');
  db.toolActions.set(app.user(), db.access.epoch(), name, 'deny', 'analyst');
  expect(db.toolActions.policy(app.user(), name, 'analyst', 'mcp/docs.toml')).toBe('deny');
  db.toolActions.set(app.user(), db.access.epoch(), name, 'allow', 'analyst', 'repo/catalog-api/mcp/docs.toml');
  expect(db.toolActions.policy(app.user(), name, 'analyst', 'repo/catalog-api/mcp/docs.toml')).toBe('allow');
  expect(db.toolActions.policy(app.user(), name, 'analyst', 'mcp/docs.toml')).toBe('deny');
  db.toolActions.set(app.user(), db.access.epoch(), name, 'ask', 'analyst', 'mcp/docs.toml');
  expect(db.toolActions.policy(app.user(), name, 'analyst', 'mcp/docs.toml')).toBe('ask');
  expect(db.toolActions.policy(app.user(), name, 'analyst', 'repo/catalog-api/mcp/docs.toml')).toBe('allow');
});

it('exports different role policies and one shared domain restriction across identical project aliases', async () => {
  const { portableSnapshot } = await import('./settings-transfer');
  const user = app.card();
  const project = { ...user, path: 'repo/catalog-api/mcp/docs.toml', origin: { kind: 'repo' as const, key: 'catalog-api' } };
  const [entry] = app.servers.active(app.user());
  const scan = vi.spyOn(app.servers, 'known').mockReturnValue([entry!, { ...entry!, card: project }]);
  try {
    const name = toolAlias('docs', 'search');
    db.toolActions.set(app.user(), db.access.epoch(), name, 'deny', 'analyst', user.path);
    db.toolActions.set(app.user(), db.access.epoch(), name, 'ask', 'analyst', project.path);
    db.toolActions.set(app.user(), db.access.epoch(), 'stdio/docs', 'deny');
    db.memory(app.user()).claim();
    const rules = portableSnapshot(db, app.user(), handler).permissions.external;
    const relevant = rules.filter(row => row.name === name && row.role === 'analyst');
    expect(relevant).toHaveLength(2);
    expect(relevant.find(row => row.origin.kind === 'user')?.policy).toBe('deny');
    expect(relevant.find(row => row.origin.kind === 'repo')?.policy).toBe('ask');
    expect(rules.every(row => row.domain === 'deny' && row.endpoint === 'stdio/docs')).toBe(true);
    expect(JSON.stringify(rules)).not.toContain('.toml');
  } finally { scan.mockRestore(); }
});

it('keeps source and domain restrictions after switching a server off without exporting grants or approval metadata', async () => {
  const { path } = app.card();
  const name = toolAlias('docs', 'search');
  db.toolActions.set(app.user(), db.access.epoch(), name, 'deny', 'analyst', path);
  db.toolActions.set(app.user(), db.access.epoch(), name, 'allow', 'chat', path);
  db.toolActions.set(app.user(), db.access.epoch(), 'stdio/docs', 'deny');
  const original = handler.policies(app.user());
  expect(await app.act('disable')).toMatchObject({ ok: true });
  const result = handler.policies(app.user());
  expect(result).toEqual(original);
  expect(result.find(row => row.role === 'analyst' && row.name === name)).toMatchObject({ domain: 'deny', policy: 'deny' });
  expect(JSON.stringify(result)).not.toMatch(/allow|approved|digest|revision|toml/);
});
