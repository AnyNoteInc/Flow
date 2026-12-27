import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import type { Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { ExternalReadError, toolAuthority, type ToolAudit } from '@flow/mcp';
import { summaryGraph, toolAlias, type EditServerRights, type ToolCard, type ToolPolicy, type ToolSubject } from '@flow/shared';
import { localProject } from './access';
import { httpServer, programFile, serverFixture, testTools, type ServerFixture } from './mcp-fixture';
import type { McpServers } from './mcp-servers';
import { callNews, type Decided } from './stored-calls';
import { externalTools, type ExternalTools } from './tool-access';
import { workflowCatalog } from './workflow-catalog';

const flow = 'enabled_tools=["search","add_comment"]\n[mcp_servers.docs.flow]\nagents=["analyst","chat"]\n';
const demo = programFile('docs') + flow;
let app: ServerFixture, home: string, db: Storage, handler: ExternalTools, call: MockInstance<McpServers['call']>;
let time = Date.now(), ready = true;
let authority: ReturnType<typeof toolAuthority>;
const reviewed = vi.fn();
const decided = vi.fn<(result: Decided) => void>();
const chat = { area: 'personal' as const, conversation: randomUUID() };
const answered = () => vi.waitFor(() => { expect(decided).toHaveBeenCalled(); return decided.mock.calls.at(-1)![0]; });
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
async function policy(tool: string, change: ToolPolicy | EditServerRights['change'], path = 'mcp/docs.toml') {
  const { epoch, entries } = await handler.handlers['mcp.permissions']!({ generation });
  const { revision, digest } = entries.find(entry => entry.path === path && entry.tool === tool)!;
  return handler.handlers['mcp.setPermission']!({ generation, epoch, path, revision, digest, change: typeof change === 'string' ? { kind: 'tools', tools: [tool], policy: change } : change });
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
  handler = externalTools({ reviewed, decided, home, db, redactor: app.redactor, current, ready: () => ready, servers: app.servers, now: () => time, changed: vi.fn(),
    owner: id => !id || id === generation ? app.state.user : undefined, permissionsChanged: () => authority.refresh() });
  authority = toolAuthority({ operations: () => ({}), external: handler.operations, isolated: () => true,
    policy: () => 'deny', sensitive: app.redactor.containsSecret, now: () => time, current,
    audit: entry => { db.permissions.audit(entry); events.push(entry); } });
}
async function shut() {
  authority.clear(); handler.reset();
  await app.close();
}
beforeEach(async () => {
  reviewed.mockClear();
  decided.mockClear();
  events.length = 0;
  ready = true;
  await open();
});
afterEach(shut);

it('enforces role, active step, project and domain without querying a peer on denied paths', async () => {
  const id = 'daily';
  app.write(demo + 'projects=["billing-api"]\nworkflows=["daily"]\n');
  await approve();
  const plain = summaryGraph(id, 'billing-api', 'billing');
  const graph = { ...plain, nodes: plain.nodes.map(node => node.id === 'analyst' && node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers: ['docs'] } } : node) };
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

it('asks without waiting and makes exactly the reviewed call once, with matching audit and log events', async () => {
  await expect(policy('add_comment', 'allow')).rejects.toThrow();
  const { frame, subject, release } = connect(chat);
  expect(await frame('add_comment', { ...comment, text: 'protected-control' })).toMatchObject({ type: 'refused' });
  const asked = await frame('add_comment', comment);
  const [card] = await cards();
  expect(asked).toMatchObject({ type: 'output', data: { status: 'waiting', cardId: card!.id } });
  // The turn is over before the person answers.
  release();
  expect(card).toMatchObject({ status: 'pending', toolRequest: { input: comment, server: 'docs', conversation: chat.conversation } });
  expect(decide({ ...card!, digest: 'f'.repeat(64) })).toEqual({ result: 'gone' });
  expect(call).not.toHaveBeenCalled();
  card!.toolRequest.input.text = 'Edited in the view';
  expect(decide(card!)).toEqual({ result: 'applied' });
  expect(decide(card!)).toEqual({ result: 'gone' });
  expect((await cards())[0]).toMatchObject({ status: 'applying' });
  const news = await answered();
  expect(news).toMatchObject({ status: 'done', subject, card: { id: card!.id, status: 'done', outcome: { text: expect.stringContaining('PAY-241') } }, result: { truncated: false } });
  expect(callNews(news)).toMatchObject({ go: true, text: expect.stringContaining('вызов выполнен'), shown: 'Выполнено: «add_comment» на сервере «docs».' });
  expect(call).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledWith(app.user(), expect.anything(), expect.objectContaining({ wire: 'add_comment' }), comment, expect.anything());
  expect((await cards())[0]).toMatchObject({ status: 'done' });
  expect(reviewed.mock.calls.map(([status]) => status)).toEqual(['pending', 'approved', 'done']);
  const audit = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try {
    const rows = audit.prepare("SELECT action FROM audit_log WHERE actor='thread' AND action LIKE 'mcp.%' ORDER BY id").pluck().all();
    expect(rows).toEqual(events.map(event => 'mcp.' + event.status));
    expect(audit.prepare("SELECT action,target FROM audit_log WHERE action LIKE 'mcp.review.%' ORDER BY id").all())
      .toEqual([{ action: 'mcp.review.approved', target: card!.id }, { action: 'mcp.review.done', target: card!.id }]);
    expect(audit.prepare('SELECT digest FROM approvals WHERE item_id=?').pluck().get(card!.id)).toBe(card!.digest);
    expect(audit.prepare("SELECT json_extract(content,'$.outcome') FROM inbox_items").pluck().all()).toEqual(['done']);
    expect(JSON.stringify(audit.prepare('SELECT * FROM inbox_items').all())).not.toContain(comment.text);
  } finally { audit.close(); }
});

it('keeps one card for equal requests and leaves places for others', async () => {
  const { frame } = connect(chat);
  const ask = async (text: string, by = frame) => (await by('add_comment', { ...comment, text }) as { data: Record<string, unknown> }).data;
  const { cardId } = await ask('1');
  expect(await ask('1')).toEqual({ status: 'waiting', cardId });
  for (const text of ['2', '3', '4', '5']) expect(await ask(text)).toMatchObject({ status: 'waiting' });
  expect(await ask('6')).toMatchObject({ error: 'busy' });
  const other = connect({ area: 'personal', conversation: randomUUID() });
  expect(await ask('1', other.frame)).toMatchObject({ status: 'waiting' });
  expect(await cards()).toHaveLength(6);
  handler.forget(chat.conversation);
  expect((await cards()).map(card => card.toolRequest.conversation)).toEqual([other.subject.conversation]);
  expect(decided).not.toHaveBeenCalled();
});

it('ends a card on a refusal, a late answer, a changed server, another owner and a withdrawn right', async () => {
  for (const flag of ['reject', 'elapsed', 'changed', 'owner', 'deny', 'domain', 'removed']) {
    decided.mockClear();
    const { frame } = connect(chat);
    await frame('add_comment', comment);
    const card = (await cards()).find(item => item.status === 'pending')!;
    expect(card, flag).toBeDefined();
    // The end of a turn, a new Codex session and an unrelated right are nothing to the card.
    authority.clear();
    db.access.change({ kind: 'tool', epoch: db.access.epoch(), role: 'chat', name: 'watch_list', policy: 'ask' }, localProject);
    handler.refresh();
    expect((await cards()).find(item => item.id === card.id)).toMatchObject({ status: 'pending' });
    if (flag === 'reject') expect(decide(card, 'reject')).toEqual({ result: 'applied' });
    if (flag === 'elapsed') time += 61 * 60_000;
    if (flag === 'changed') { app.write(programFile('docs', '--collection', 'catalog') + flow); app.servers.refresh(); }
    if (flag === 'owner') app.state.user = 'c'.repeat(64);
    if (flag === 'deny') await policy('add_comment', 'deny');
    if (flag === 'domain') await policy('add_comment', { kind: 'domain', policy: 'deny' });
    if (flag === 'removed') expect(await app.act('disable')).toMatchObject({ ok: true });
    expect(decide(card), flag).toEqual({ result: 'gone' });
    if (flag === 'owner') { handler.reset(); expect(decided).not.toHaveBeenCalled(); app.state.user = 'a'.repeat(64); }
    else {
      const news = decided.mock.calls[0]![0];
      expect(news, flag).toMatchObject(flag === 'reject' ? { status: 'rejected' } :
        { status: 'expired', card: { outcome: { reason: flag === 'elapsed' ? 'elapsed' : 'changed' } } });
      expect(callNews(news).go).toBeUndefined();
    }
    if (flag === 'deny') await policy('add_comment', 'ask');
    if (flag === 'domain') await policy('add_comment', { kind: 'domain', policy: 'allow' });
    if (flag === 'changed' || flag === 'removed') { app.write(demo); app.servers.refresh(); await approve(); }
  }
  expect(call).not.toHaveBeenCalled();
});

it('checks the right again just before the call leaves and never repeats a call nobody confirmed', async () => {
  const ask = async () => {
    decided.mockClear();
    await connect(chat).frame('add_comment', { ...comment, text: randomUUID() });
    return (await cards()).findLast(item => item.status === 'pending')!;
  };
  const first = await ask();
  const original = call.getMockImplementation();
  call.mockImplementationOnce(async (...args) => {
    await policy('add_comment', 'deny');
    args[4].check();
    throw new Error('Sent');
  });
  decide(first);
  expect(await answered()).toMatchObject({ status: 'failed', card: { outcome: { reason: 'changed' } } });
  await policy('add_comment', 'ask');
  for (const [error, status, text] of [
    [new ExternalReadError('timeout', true), 'unknown', 'Он мог выполниться'], [new ExternalReadError('authorization'), 'failed', 'не удался'],
    [new ExternalReadError('withheld'), 'done', 'Ответ не показан'],
  ] as const) {
    call.mockRejectedValueOnce(error);
    decide(await ask());
    const news = await answered();
    expect(news).toMatchObject({ status, card: { outcome: { reason: error.reason } } });
    expect(callNews(news).text).toContain(text);
  }
  expect(call).toHaveBeenCalledTimes(4);
  expect(original).toBe(call.getMockImplementation());
});

it('keeps the card when the decision was not saved and ends what a closed application left', async () => {
  await connect(chat).frame('add_comment', comment);
  await connect(chat).frame('add_comment', { ...comment, text: 'Второй' });
  const [card, second] = await cards();
  const write = vi.spyOn(db.toolActions, 'decide').mockImplementationOnce(() => { throw new Error('Write failed'); });
  expect(() => decide(card!)).toThrow('Write failed');
  expect((await cards())[0]).toMatchObject({ status: 'pending' });
  write.mockRestore();
  // The application closes while the call is being made: its result is never known.
  vi.spyOn(db.toolActions, 'settle').mockImplementationOnce(() => { throw new Error('Closed'); });
  decide(card!);
  await answered();
  reviewed.mockClear();
  const reopen = () => externalTools({ reviewed, decided, home, db, servers: app.servers, owner: app.user, current: () => true, ready: () => true, redactor: createRedactor(),
    changed: vi.fn(), permissionsChanged: vi.fn() });
  reopen(); reopen();
  expect(reviewed.mock.calls).toEqual([['unknown', expect.objectContaining({ id: card!.id })], ['expired', expect.objectContaining({ id: second!.id, threadId: second!.toolRequest.threadId })]]);
  expect(decide(second!)).toEqual({ result: 'gone' });
  expect(call).toHaveBeenCalledOnce();
});

it('gives a live chat every tool of its servers with their own parameters', async () => {
  await shut();
  await open('live');
  app.write(programFile('Трекер'), 'tracker.toml');
  expect(await app.act('connect', {}, app.card('mcp/tracker.toml'))).toMatchObject({ ok: true });
  const { name } = app.card('mcp/tracker.toml');
  const names = async (scope: Partial<ToolSubject>) => ((await connect(scope).frame()) as { tools: { name: string }[] }).tools.map(tool => tool.name).sort();
  expect(await names({ area: 'personal' })).toEqual([toolAlias('docs', 'add_comment'), toolAlias('docs', 'search'), ...['add_comment', 'get_issue', 'search'].map(tool => toolAlias(name, tool))].sort());
  const { tools } = await connect({ area: 'personal' }).frame() as { tools: { description: string; inputSchema: object }[] };
  expect(tools[0]).toMatchObject({ description: 'Сервер «docs». Поиск учебного обращения', inputSchema: (testTools[0] as { inputSchema: object }).inputSchema });
  // The assistant of the process editor and a chat about processes have tools of their own.
  expect(await names({})).toEqual([]);
  expect(await connect({ area: 'personal' }).frame('search', search)).toMatchObject({ type: 'output', data: { untrustedText: expect.stringContaining('PAY-241') } });
  expect(await connect({ area: 'personal' }).frame('add_comment', comment)).toMatchObject({ type: 'output', data: { status: 'waiting' } });
  handler.reset();
  // The person lets a tool that says nothing about itself work without questions.
  const rights = async () => (await handler.handlers['mcp.permissions']!({ generation })).entries.filter(entry => entry.path === 'mcp/tracker.toml' && entry.tool === 'get_issue');
  expect(new Set((await rights()).map(entry => entry.selected))).toEqual(new Set(['ask']));
  await policy('get_issue', 'allow', 'mcp/tracker.toml');
  // One choice holds for the chat and for the steps of processes.
  expect((await rights()).map(entry => [entry.role, entry.selected])).toEqual(['chat', 'analyst', 'developer', 'reviewer'].map(role => [role, 'allow']));
  expect(await connect({ area: 'personal' }, name).frame('get_issue', { issueKey: 'PAY-241' })).toMatchObject({ type: 'output' });
  expect(await cards()).toEqual([]);
});

it('lets an observation call by the clock only what its server says is a reading, with the right «Разрешить» and without a turn (S8-10)', async () => {
  app.write(programFile('Трекер'), 'tracker.toml');
  expect(await app.act('connect', {}, app.card('mcp/tracker.toml'))).toMatchObject({ ok: true });
  const tracker = app.card('mcp/tracker.toml').name;
  // Nobody's turn: the session and the thread are made for this call.
  const subject: ToolSubject = { role: 'chat', area: 'mcp', account: app.user(), session: randomUUID(), threadId: randomUUID() };
  const names = (scope: Partial<ToolSubject> = {}) => handler.scheduled({ ...subject, ...scope }).map(item => item.description.name).sort();
  expect(handler.operations(subject)).toEqual([]);
  expect(names()).toEqual([toolAlias('docs', 'search'), toolAlias(tracker, 'search')].sort());
  // A tool that says nothing about itself stays out even when the person allowed it for the chat.
  await policy('get_issue', 'allow', 'mcp/tracker.toml');
  expect(names()).not.toContain(toolAlias(tracker, 'get_issue'));
  for (const scope of [{ role: 'analyst' }, { role: 'assistant' }, { runId: randomUUID(), workflowId: 'daily' }, { account: 'f'.repeat(64) }, { account: undefined }] as Partial<ToolSubject>[]) expect(names(scope)).toEqual([]);
  const operation = handler.scheduled(subject).find(item => item.description.name === toolAlias('docs', 'search'))!;
  expect(operation.ask).toBeUndefined();
  const read = (check = () => {}) => Promise.resolve(operation.run(operation.parse(search), { subject, decision: 'allow', signal: new AbortController().signal, check }));
  expect(await read()).toMatchObject({ untrustedText: expect.stringContaining('PAY-241') });
  // The right is asked again on every call, also right before it leaves.
  call.mockClear();
  let asked = 0;
  await expect(read(() => { if (++asked === 2) app.state.user = undefined; })).rejects.toThrow();
  app.state.user = subject.account;
  ready = false;
  expect(operation.policy()).toBe('deny');
  await expect(read()).rejects.toThrow();
  expect(names()).toEqual([]);
  ready = true;
  for (const right of ['ask', 'deny'] as const) {
    await policy('search', right);
    expect(names()).toEqual([toolAlias(tracker, 'search')]);
    await expect(read()).rejects.toThrow();
  }
  await policy('search', 'allow');
  await app.act('disable');
  await expect(read()).rejects.toThrow();
  expect(names()).toEqual([toolAlias(tracker, 'search')]);
});

it('changes the right of several tools together or of none, and never allows one that changes data', async () => {
  app.write(programFile('Трекер'), 'tracker.toml');
  await app.act('connect', {}, app.card('mcp/tracker.toml'));
  const selected = async () => Object.fromEntries((await handler.handlers['mcp.permissions']!({ generation })).entries.filter(entry => entry.path === 'mcp/tracker.toml' && entry.role === 'chat').map(entry => [entry.tool, entry.selected]));
  const before = await selected();
  for (const tools of [['get_issue', 'add_comment'], ['get_issue', 'no_such_tool']])
    await expect(policy('search', { kind: 'tools', tools, policy: 'allow' }, 'mcp/tracker.toml')).rejects.toThrow();
  expect(await selected()).toEqual(before);
  await policy('search', { kind: 'tools', tools: ['search', 'get_issue', 'add_comment'], policy: 'deny' }, 'mcp/tracker.toml');
  expect(await selected()).toEqual({ search: 'deny', get_issue: 'deny', add_comment: 'deny' });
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
  db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name }, 'deny');
  expect(db.toolActions.policy(app.user(), { role: 'analyst', name, path: 'mcp/docs.toml', wire: 'search' })).toBe('deny');
  db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name, path: 'repo/catalog-api/mcp/docs.toml', wire: 'search' }, 'allow');
  expect(db.toolActions.policy(app.user(), { role: 'analyst', name, path: 'repo/catalog-api/mcp/docs.toml', wire: 'search' })).toBe('allow');
  expect(db.toolActions.policy(app.user(), { role: 'analyst', name, path: 'mcp/docs.toml', wire: 'search' })).toBe('deny');
  db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name, path: 'mcp/docs.toml', wire: 'search' }, 'ask');
  expect(db.toolActions.policy(app.user(), { role: 'analyst', name, path: 'mcp/docs.toml', wire: 'search' })).toBe('ask');
  expect(db.toolActions.policy(app.user(), { role: 'analyst', name, path: 'repo/catalog-api/mcp/docs.toml', wire: 'search' })).toBe('allow');
});

it('exports different role policies and one shared domain restriction across identical project aliases', async () => {
  const { portableSnapshot } = await import('./settings-transfer');
  const user = app.card();
  const project = { ...user, path: 'repo/catalog-api/mcp/docs.toml', origin: { kind: 'repo' as const, key: 'catalog-api' } };
  const [entry] = app.servers.active(app.user());
  const scan = vi.spyOn(app.servers, 'known').mockReturnValue([entry!, { ...entry!, card: project }]);
  try {
    const name = toolAlias('docs', 'search');
    db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name, path: user.path, wire: 'search' }, 'deny');
    db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name, path: project.path, wire: 'search' }, 'ask');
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
  db.toolActions.set(app.user(), db.access.epoch(), { role: 'analyst', name, path: path, wire: 'search' }, 'deny');
  db.toolActions.set(app.user(), db.access.epoch(), { role: 'chat', name, path: path, wire: 'search' }, 'allow');
  db.toolActions.set(app.user(), db.access.epoch(), 'stdio/docs', 'deny');
  const original = handler.policies(app.user());
  expect(await app.act('disable')).toMatchObject({ ok: true });
  const result = handler.policies(app.user());
  expect(result).toEqual(original);
  expect(result.find(row => row.role === 'analyst' && row.name === name)).toMatchObject({ domain: 'deny', policy: 'deny' });
  expect(JSON.stringify(result)).not.toMatch(/allow|approved|digest|revision|toml/);
});

it('gives neither a right nor the place in a published step to a newcomer with the same name', async () => {
  const id = 'daily', plain = summaryGraph(id, 'billing-api', 'billing');
  const graph = { ...plain, nodes: plain.nodes.map(node => node.id === 'analyst' && node.type === 'agent' ? { ...node, parameters: { ...node.parameters, servers: ['docs'] } } : node) };
  const item = workflowCatalog(home, db.graphs, createRedactor()).save({ graph, expected: null });
  const version = { revision: item.revision, digest: item.digest };
  db.graphs.apply(id, version, 'active');
  const { run } = db.runs.enqueue(id, { source: 'manual', time: new Date().toISOString(), title: 'Сводка', key: randomUUID(), project: 'billing-api' }, 0, version);
  db.runs.claim(1, [id]);
  db.runs.begin(run.id, 'agent', 'analyst');
  const target = { workflowId: id, runId: run.id, role: 'analyst' as const };
  const step = async () => (await connect(target).frame() as { tools: { name: string }[] }).tools.map(tool => tool.name).sort();
  await policy('search', 'deny');
  const own = [toolAlias('docs', 'add_comment')];
  expect(await step()).toEqual(own);
  // Earlier in the folder, the same name and tools, and the person even switched it on.
  app.write(demo, 'a.toml');
  expect(await app.act('connect', {}, app.card('mcp/a.toml'))).toMatchObject({ ok: true });
  expect(await step()).toEqual(own);
  const selected = async (path: string) => (await handler.handlers['mcp.permissions']!({ generation })).entries.find(entry => entry.path === path && entry.role === 'chat' && entry.tool === 'search')!;
  expect((await selected('mcp/docs.toml')).selected).toBe('deny');
  await policy('search', 'allow', 'mcp/a.toml');
  expect((await selected('mcp/docs.toml')).selected).toBe('deny');
  // Without the first one the step has no server at all.
  await app.act('remove', {}, app.card('mcp/docs.toml'));
  app.restart();
  expect(app.card('mcp/a.toml').name).not.toBe('docs');
});
