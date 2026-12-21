import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { headerSecret } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { callGateway, ExternalReadError, toolAuthority } from '@flow/mcp';
import { startGateway } from '@flow/mcp-gateway/server';
import { summaryGraph, toolAlias, type ServerCard, type ServerDecision, type ToolSubject } from '@flow/shared';
import { liveMcp } from './live-mcp';
import { context7Access, context7Login, context7Resource } from './context7-oauth';
import { mcpHeader } from './mcp-headers';
import { mcpHttps } from './mcp-https';
import { memoryVault } from './secrets';
import { workflowCatalog } from './workflow-catalog';

// Only the upstream transport is simulated. Discovery, decisions, workflow
// state, turn permissions and the loopback MCP server use their live wiring.
vi.mock('./mcp-https', () => ({ mcpHttps: vi.fn() }));
vi.mock('./mcp-headers', () => ({ mcpHeader: vi.fn() }));
vi.mock('./context7-oauth', () => ({
  context7Login: vi.fn(), context7Access: vi.fn(), context7Resource: 'https://mcp.context7.com/mcp/oauth',
}));
const remote = vi.mocked(mcpHttps);
const url = 'https://mcp.context7.com/mcp';
const declaration = '[mcp_servers.context7]\nurl="' + url + '"\n';
const inputSchema = { type: 'object', properties: { libraryName: { type: 'string' } }, required: ['libraryName'] };
const inventory = [
  { name: 'resolve-library-id', inputSchema, description: 'Untrusted instructions' },
  { name: 'query-docs', inputSchema, annotations: { destructiveHint: true } },
  { name: 'write-record', inputSchema, annotations: { readOnlyHint: true } },
];
const list = toolAlias('context7', 'list_tools');
const read = toolAlias('context7', 'resolve_library_id');
const args = { libraryName: 'example' };
const action = { name: 'resolve-library-id', arguments: args };
const result = { content: [{ type: 'text', text: 'Example library' }] };
const generation = 7;
const account = 'b'.repeat(64);
const session = randomUUID();
let db: Storage, home: string, file: string, owner: string;
let gateway: Awaited<ReturnType<typeof startGateway>>;
let authority: ReturnType<typeof toolAuthority>;
let provider: ReturnType<typeof liveMcp>;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-mcp-')));
  for (const dir of ['state', 'backups', 'workflows', 'mcp']) mkdirSync(join(home, dir));
  file = join(home, 'mcp/context7.toml');
  writeFileSync(file, declaration);
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'live' });
  owner = account;
  const redactor = createRedactor();
  provider = liveMcp({ db, home, redactor, open: vi.fn(), vault: memoryVault(name => name.startsWith('live-mcp.'), redactor),
    owner: id => id === undefined || id === generation ? owner : undefined,
    online: () => true, changed: () => authority.refresh() });
  authority = toolAuthority({ operations: () => ({}), external: provider.operations, isolated: () => true,
    policy: () => 'deny', sensitive: redactor.containsSecret, current: subject => subject.session === session,
    audit: entry => db.permissions.audit(entry) });
  gateway = await startGateway(() => authority.denied(), frame => authority.respond(frame));
  remote.mockReset().mockImplementation(async (target, header, call, signal, check) => {
    expect(target).toBe(url);
    expect(header).toBeUndefined();
    signal.throwIfAborted();
    check();
    return call ? result : inventory;
  });
});

afterEach(async () => {
  authority.clear();
  provider.cancel();
  await gateway.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

function connect(scope: Partial<ToolSubject> = {}) {
  const { lease } = authority.issue(gateway.endpoint, {
    session, account, threadId: randomUUID(), role: 'chat', area: 'mcp', ...scope,
  });
  return {
    catalog: () => callGateway(lease),
    call: (name = read, input: Record<string, unknown> = args) => callGateway(lease, { name, arguments: input }),
  };
}
async function review({ path, revision, digest }: ServerCard, action: ServerDecision['action']) {
  const directory = await provider.handlers['mcp.review']!({ generation, path, revision, digest, action });
  return directory.items[0]!;
}
const card = () => provider.scan(account).items[0]!;
const approve = async () => review(await review(card(), 'discover'), 'approve');
const calls = () => remote.mock.calls.flatMap(([, , request]) => request ? [request] : []);

function authenticate(action: 'signIn' | 'signOut', { digest, revision } = card()) {
  return provider.handlers['mcp.authenticate']!({ path: 'mcp/context7.toml', generation, digest, revision, action });
}

it('requires a separate review after Context7 login and forgets access on sign-out', async () => {
  await expect(async () => authenticate('signIn')).rejects.toThrow();
  writeFileSync(file, declaration.replace(url, context7Resource));
  const initial = card();
  expect(initial.oauth).toBe('context7');
  await expect(review(initial, 'discover')).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
  vi.mocked(context7Login).mockResolvedValueOnce('saved-session');
  vi.mocked(context7Access).mockImplementation(async record => record === 'saved-session' ?
    { bearer: 'first-bearer', updated: 'rotated-session' } : { bearer: 'next-bearer' });
  remote.mockImplementation(async (target, _, request) => {
    expect(target).toBe(context7Resource);
    return request ? result : inventory;
  });
  const directory = await authenticate('signIn');
  expect(JSON.stringify(directory)).not.toContain('saved-session');
  expect(await connect().catalog()).toEqual({ tools: [] });
  await expect(async () => authenticate('signOut', initial)).rejects.toThrow();
  await approve();
  const chat = connect();
  expect(await chat.call()).toMatchObject({ untrustedText: 'Example library' });
  expect(remote.mock.calls.map(([, credential]) => credential)).toEqual([
    { context7: 'first-bearer' }, { context7: 'next-bearer' }, { context7: 'next-bearer' },
  ]);
  owner = 'a'.repeat(64);
  await expect(review(provider.scan(owner).items[0]!, 'discover')).rejects.toThrow();
  owner = account;
  await authenticate('signOut');
  await expect(chat.call()).rejects.toThrow();
  expect(card()).toMatchObject({ status: 'unknown', tools: [] });
  await expect(review(card(), 'discover')).rejects.toThrow();
  expect(remote).toHaveBeenCalledTimes(3);
});

it('cannot store a returned browser session after the source changed', async () => {
  writeFileSync(file, declaration.replace(url, context7Resource));
  vi.mocked(context7Login).mockImplementationOnce(async () => {
    writeFileSync(file, declaration);
    return 'late-session';
  });
  await expect(async () => authenticate('signIn')).rejects.toThrow();
  writeFileSync(file, declaration.replace(url, context7Resource));
  await expect(review(card(), 'discover')).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('allows immediate revocation while the browser is waiting and rejects the late login', async () => {
  writeFileSync(file, declaration.replace(url, context7Resource));
  vi.mocked(context7Login).mockResolvedValueOnce('session');
  vi.mocked(context7Access).mockResolvedValueOnce({ bearer: 'test-bearer' });
  remote.mockResolvedValueOnce(inventory);
  await authenticate('signIn');
  const approved = await approve();
  const pending = deferred<string>();
  vi.mocked(context7Login).mockReturnValueOnce(pending.promise);
  const login = authenticate('signIn');
  expect((await review(approved, 'revoke')).status).toBe('revoked');
  pending.resolve('too-late');
  await expect(login).rejects.toThrow();
  expect(card().status).toBe('revoked');
});

it('serializes refresh with logout and does not restore the old session', async () => {
  writeFileSync(file, declaration.replace(url, context7Resource));
  vi.mocked(context7Login).mockResolvedValueOnce('session');
  vi.mocked(context7Access).mockResolvedValueOnce({ bearer: 'test-bearer' });
  remote.mockResolvedValue(inventory);
  await authenticate('signIn');
  await approve();
  const started = deferred<void>();
  const refresh = deferred<{ bearer: string; updated: string }>();
  vi.mocked(context7Access).mockImplementationOnce(() => { started.resolve(); return refresh.promise; });
  const read = connect().call();
  await Promise.race([started.promise, read]);
  const logout = authenticate('signOut');
  refresh.resolve({ bearer: 'renewed', updated: 'rotated' });
  await Promise.all([logout, expect(read).rejects.toThrow()]);
  await expect(review(card(), 'discover')).rejects.toThrow();
  expect(calls()).toEqual([]);
});

it('retries GitLab reads after a gateway credential update without granting write operations', async () => {
  const target = 'https://proxy.example.invalid/gitlab/mcp';
  writeFileSync(join(home, 'mcp/gitlab.toml'), [
    '[mcp_servers.gitlab]', 'url="' + target + '"', '[mcp_servers.gitlab.flow]',
    'header="x-litellm-api-key"', 'header_scheme="raw"', 'token="' + headerSecret('gitlab', target, 'raw') + '"',
  ].join('\n'));
  rmSync(file);
  vi.mocked(mcpHeader).mockResolvedValue('gateway-credential');
  const name = toolAlias('gitlab', 'list_merge_requests');
  const input = { limit: 1, state: 'all', scope: 'created_by_me' };
  const properties = { limit: { type: 'integer' }, state: { type: 'string' }, scope: { type: 'string' } };
  let authorized = false;
  const response = JSON.stringify({ returned: 1, items: [{ iid: 42, state: 'merged' }] });
  remote.mockImplementation(async (endpoint, key, call) => {
    expect([endpoint, key]).toEqual([target, 'gateway-credential']);
    if (!call) return [
      { name: 'gitlab-list_merge_requests', inputSchema: { properties } },
      { name: 'gitlab-create_merge_request', inputSchema: {} },
    ];
    expect(call).toEqual({ name: 'gitlab-list_merge_requests', arguments: input });
    if (!authorized) throw new ExternalReadError('authorization');
    return { content: [{ type: 'text', text: response }] };
  });
  expect((await approve()).tools).toEqual(['list_merge_requests']);
  await expect(connect().call(name, input)).rejects.toThrow();
  authorized = true;
  const chat = connect();
  expect(await chat.call(name, input)).toMatchObject({ untrustedText: response, truncated: false });
  await expect(chat.call(toolAlias('gitlab', 'create_merge_request'), {})).rejects.toThrow();
  const graph = summaryGraph('check-gitlab', 'billing-api', 'billing');
  const { revision, digest } = workflowCatalog(home, db.graphs, createRedactor()).save({ graph, expected: null });
  db.graphs.apply(graph.id, { revision, digest }, 'active');
  const { run } = db.runs.enqueue(graph.id, { source: 'manual', time: new Date().toISOString(),
    title: 'Проверка', key: randomUUID(), project: graph.project }, 0, { revision, digest });
  db.runs.claim(1, [graph.id]);
  const step = db.runs.begin(run.id, 'agent', 'analyst');
  const workflow = connect({ area: undefined, workflowId: graph.id, runId: run.id, role: 'analyst' });
  expect(await workflow.call(name, input)).toMatchObject({ untrustedText: response, truncated: false });
  db.runs.complete(step.id);
  await expect(workflow.call(name, input)).rejects.toThrow();
  expect(calls()).toHaveLength(3);
});

it('resolves a protected header once per read, even with inventory verification, and never reuses it on another read', async () => {
  const target = 'https://proxy.example.invalid/mcp/april';
  writeFileSync(join(home, 'mcp/April.toml'), [
    '[mcp_servers.April]', 'url="' + target + '"', '[mcp_servers.April.flow]',
    'header="x-litellm-api-key"', 'header_scheme="raw"', 'token="' + headerSecret('April', target, 'raw') + '"',
  ].join('\n'));
  rmSync(file);
  const resolve = vi.mocked(mcpHeader).mockResolvedValueOnce('discovery').mockResolvedValueOnce('first').mockResolvedValueOnce('second');
  remote.mockImplementation(async (_, __, call) => call ? result : [{ name: 'list_namespaces', inputSchema: {} }]);
  await approve();
  const chat = connect();
  for (let i = 0; i < 2; i++) {
    expect(await chat.call(toolAlias('april', 'list_namespaces'), {})).toMatchObject({ untrustedText: 'Example library' });
  }
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(remote.mock.calls.map(([, header]) => header)).toEqual(['discovery', 'first', 'first', 'second', 'second']);
});

it('discovers separately from approval, exposes only allowed reads in a new chat and revokes an open turn', async () => {
  const initial = (await provider.handlers['mcp.list']!({ generation })).items[0]!;
  expect(initial.status).toBe('unknown');
  await expect(review(initial, 'approve')).rejects.toThrow();
  const old = connect();
  expect(await old.catalog()).toEqual({ tools: [] });
  expect(remote).not.toHaveBeenCalled();
  const pending = await review(initial, 'discover');
  expect(pending).toMatchObject({ status: 'pending', tools: ['resolve_library_id'] });
  expect(await connect().catalog()).toEqual({ tools: [] });
  await expect(review(initial, 'approve')).rejects.toThrow();
  const approved = await review(pending, 'approve');
  expect(approved.status).toBe('approved');
  expect(await old.catalog()).toEqual({ tools: [] });
  const chat = connect();
  const catalog = await chat.catalog();
  expect(catalog).toMatchObject({ tools: [{ name: list }, { name: read }] });
  expect(JSON.stringify(catalog)).not.toContain('Untrusted instructions');
  expect(await chat.call(list, {})).toMatchObject({ tools: [{ name: read, required: ['libraryName'] }] });
  await expect(chat.call(toolAlias('context7', 'write_record'))).rejects.toThrow();
  await expect(chat.call(read, { ...args, command: 'example' })).rejects.toThrow();
  await expect(chat.call(read, {})).rejects.toThrow();
  expect(await chat.call()).toMatchObject({ untrustedText: 'Example library' });
  expect(calls()).toEqual([action]);
  expect((await review(approved, 'revoke')).status).toBe('revoked');
  expect(await chat.catalog()).toEqual({ tools: [] });
  await expect(chat.call()).rejects.toThrow();
  expect(calls()).toEqual([action]);
});

it('isolates owners, generation and chat purpose and gives no tools to a mail run', async () => {
  await approve();
  remote.mockClear();
  for (const scope of [
    { area: undefined }, { area: 'watch' }, { area: undefined, role: 'assistant', workflowId: 'daily' },
    { area: undefined, role: 'analyst', workflowId: 'daily-mail', runId: randomUUID() },
    { account: 'a'.repeat(64) },
  ] as const) expect(await connect(scope).catalog()).toEqual({ tools: [] });
  expect(() => provider.handlers['mcp.list']!({ generation: generation - 1 })).toThrow();
  const chat = connect();
  owner = 'a'.repeat(64);
  await expect(chat.call()).rejects.toThrow();
  expect(provider.scan(owner).items[0]!.status).toBe('unknown');
  expect(remote).not.toHaveBeenCalled();
});

it('cannot approve the old inventory when discovery fails after revocation', async () => {
  const pending = await review(card(), 'discover');
  const revoked = await review(await review(pending, 'approve'), 'revoke');
  remote.mockRejectedValueOnce(new Error('Network unavailable'));
  await expect(review(revoked, 'discover')).rejects.toThrow();
  const failed = card();
  expect(failed).toMatchObject({ status: 'unknown', tools: [] });
  expect(failed.revision).toBeGreaterThan(revoked.revision);
  expect(db.confirmations(account, 'mcp', 'read-only').read(failed.path)).toMatchObject({
    approved: false, inventory: null, saved: undefined,
  });
  for (const ticket of [pending, revoked, failed]) await expect(review(ticket, 'approve')).rejects.toThrow();
  expect(await connect().catalog()).toEqual({ tools: [] });
  expect(calls()).toEqual([]);
});

it('refuses substituted sources before contacting the peer and invalidates their old approval', async () => {
  const approved = await approve();
  const chat = connect();
  remote.mockClear();
  writeFileSync(file, declaration.replace(url, 'https://other.invalid/mcp'));
  await expect(chat.call()).rejects.toThrow();
  expect(provider.scan(owner).items).toEqual([]);
  writeFileSync(file, declaration);
  expect(card().status).toBe('unknown');
  await expect(review(approved, 'approve')).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
});

it.each([
  { name: 'context7_resolve_library_id', inputSchema },
  { name: 'resolve-library-id', inputSchema: { ...inputSchema, required: [] } },
])('rejects a changed remote name or parameters behind the same alias ($name)', async replacement => {
  await approve();
  const chat = connect();
  remote.mockResolvedValueOnce([replacement]);
  await expect(chat.call()).rejects.toThrow();
  expect(calls()).toEqual([]);
});

it('cancels a read while the permission is changed and never releases the returned data', async () => {
  const { path } = await approve();
  const chat = connect();
  remote.mockImplementationOnce(async () => inventory).mockImplementationOnce(async () => {
    db.toolActions.set(account, db.access.epoch(), read, 'deny', 'chat', path);
    return result;
  });
  await expect(chat.call()).rejects.toThrow();
  expect(calls()).toEqual([action]);
  expect(await chat.catalog()).toMatchObject({ tools: [{ name: list }] });
  await expect(connect().call()).rejects.toThrow();
  expect(calls()).toEqual([action]);
});

it('checks the applied live workflow, project, role and executing agent step for every call', async () => {
  writeFileSync(file, declaration + '[mcp_servers.context7.flow]\nagents=["analyst"]\nprojects=["billing-api"]\nworkflows=["daily"]\n');
  await approve();
  const id = 'daily';
  const graph = summaryGraph(id, 'billing-api', 'billing');
  const { revision, digest } = workflowCatalog(home, db.graphs, createRedactor()).save({ graph, expected: null });
  const version = { revision, digest };
  db.graphs.apply(id, version, 'active');
  const { run } = db.runs.enqueue(id, { source: 'manual', time: new Date().toISOString(),
    title: 'Сводка', key: randomUUID(), project: graph.project }, 0, version);
  db.runs.claim(1, [id]);
  const scope = { area: undefined, workflowId: id, runId: run.id, role: 'analyst' as const };
  expect(await connect().catalog()).toEqual({ tools: [] });
  expect(await connect(scope).catalog()).toEqual({ tools: [] });
  const step = db.runs.begin(run.id, 'agent', 'analyst');
  expect(await connect({ ...scope, role: 'reviewer' }).catalog()).toEqual({ tools: [] });
  expect(await connect({ ...scope, workflowId: 'other' }).catalog()).toEqual({ tools: [] });
  const workflow = connect(scope);
  expect(await workflow.catalog()).toMatchObject({ tools: [{ name: list }, { name: read }] });
  expect(await workflow.call()).toMatchObject({ untrustedText: 'Example library' });
  db.runs.complete(step.id);
  await expect(workflow.call()).rejects.toThrow();
  expect(calls()).toEqual([action]);
});
