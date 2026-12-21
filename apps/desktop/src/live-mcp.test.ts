import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { headerSecret } from '@flow/config';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { callGateway, toolAuthority } from '@flow/mcp';
import { startGateway } from '@flow/mcp-gateway/server';
import { summaryGraph, toolAlias, type ServerCard, type ServerDecision, type ToolSubject } from '@flow/shared';
import { liveMcp } from './live-mcp';
import { mcpHeader } from './mcp-headers';
import { mcpHttps } from './mcp-https';
import { memoryVault } from './secrets';
import { workflowCatalog } from './workflow-catalog';

// Only the upstream transport is simulated. Discovery, decisions, workflow
// state, turn permissions and the loopback MCP server use their live wiring.
vi.mock('./mcp-https', () => ({ mcpHttps: vi.fn() }));
vi.mock('./mcp-headers', () => ({ mcpHeader: vi.fn() }));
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
  provider = liveMcp({ db, home, redactor, vault: memoryVault([], redactor),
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
