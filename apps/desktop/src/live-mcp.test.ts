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
import { summaryGraph, toolAlias, withoutRemovedSteps, type ServerCard, type ServerDecision, type ToolSubject } from '@flow/shared';
import { liveMcp } from './live-mcp';
import { context7Access, context7Login, context7Resource } from './context7-oauth';
import { mcpHeader } from './mcp-headers';
import { mcpHttps } from './mcp-https';
import { createVault, type Vault } from './secrets';
import { workflowCatalog } from './workflow-catalog';

// Simulate upstream services and OS key storage. Discovery, decisions, workflow
// state, turn permissions and the loopback MCP server use their live wiring.
vi.mock('./mcp-https', () => ({ mcpHttps: vi.fn() }));
vi.mock(import('./mcp-headers'), async original => ({ ...await original(), mcpHeader: vi.fn() }));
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
const records = new Map<string, Buffer>();
let session: string, vault: Vault;
let db: Storage, home: string, file: string, owner: string;
let gateway: Awaited<ReturnType<typeof startGateway>>;
let authority: ReturnType<typeof toolAuthority>;
let provider: ReturnType<typeof liveMcp>;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-live-mcp-')));
  for (const dir of ['state', 'backups', 'workflows', 'mcp']) mkdirSync(join(home, dir));
  file = join(home, 'mcp/context7.toml');
  writeFileSync(file, declaration);
  records.clear();
  owner = account;
  vi.mocked(mcpHeader).mockReset();
  vi.mocked(context7Login).mockReset();
  vi.mocked(context7Access).mockReset();
  await start();
  remote.mockReset().mockImplementation(async (target, header, call, signal, check) => {
    expect(target).toBe(url);
    expect(header).toBeUndefined();
    signal.throwIfAborted();
    check();
    return call ? result : inventory;
  });
});

// Only the profile and simulated OS keyring survive a restart.
async function start() {
  session = randomUUID();
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'live' });
  const redactor = createRedactor();
  vault = createVault({ redactor, encryption: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async value => Buffer.from(value).reverse(),
    decryptStringAsync: async data => ({ result: data.reverse().toString(), shouldReEncrypt: false }),
  }, entry: name => ({
    getSecret: async () => records.has(name) ? [...records.get(name)!] : null,
    setSecret: async bytes => { records.set(name, Buffer.from(bytes)); },
    deleteCredential: async () => records.delete(name),
  }) });
  provider = liveMcp({ db, home, redactor, open: vi.fn(), vault,
    owner: id => id === undefined || id === generation ? owner : undefined,
    online: () => true, changed: () => authority.refresh() });
  authority = toolAuthority({ operations: () => ({}), external: provider.operations, isolated: () => true,
    policy: () => 'deny', sensitive: redactor.containsSecret, current: subject => subject.session === session,
    audit: entry => db.permissions.audit(entry) });
  gateway = await startGateway(() => authority.denied(), frame => authority.respond(frame));
}

async function stop() {
  authority.clear();
  provider.cancel();
  await gateway.close();
  await vault.drain();
  db.close();
}

afterEach(async () => {
  await stop();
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

async function restartWithWorkflow() {
  const graph = withoutRemovedSteps(summaryGraph('check-mcp', 'billing-api', 'billing'), true);
  const { revision, digest } = workflowCatalog(home, db.graphs, createRedactor()).save({ graph, expected: null });
  db.graphs.apply(graph.id, { revision, digest }, 'active');
  await stop();
  await start();
  expect(card().status).toBe('approved');
  const { run } = db.runs.enqueue(graph.id, { source: 'manual', time: new Date().toISOString(),
    title: 'Проверка', key: randomUUID(), project: graph.project }, 0, { revision, digest });
  db.runs.claim(1, [graph.id]);
  const step = db.runs.begin(run.id, 'agent', 'analyst');
  const workflow = connect({ area: undefined, workflowId: graph.id, runId: run.id, role: 'analyst' });
  return { workflow, step };
}

it('keeps reviewed Context7 access across restart for chat and workflow and forgets it on sign-out', async () => {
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
  const { workflow, step } = await restartWithWorkflow();
  const chat = connect();
  expect(await chat.call()).toMatchObject({ untrustedText: 'Example library' });
  expect(await workflow.call()).toMatchObject({ untrustedText: 'Example library' });
  db.runs.complete(step.id);
  expect(calls()).toEqual([action, action]);
  expect(context7Login).toHaveBeenCalledOnce();
  expect(vi.mocked(context7Access).mock.calls.map(([record]) => record)).toEqual([
    'saved-session', 'rotated-session', 'rotated-session',
  ]);
  expect(remote.mock.calls.map(([, credential]) => credential)).toEqual([
    { context7: 'first-bearer' }, { context7: 'next-bearer' }, { context7: 'next-bearer' },
    { context7: 'next-bearer' }, { context7: 'next-bearer' },
  ]);
  owner = 'a'.repeat(64);
  expect(await connect({ account: owner }).catalog()).toEqual({ tools: [] });
  await expect(review(provider.scan(owner).items[0]!, 'discover')).rejects.toThrow();
  owner = account;
  await authenticate('signOut');
  await expect(chat.call()).rejects.toThrow();
  await stop();
  await start();
  expect(card()).toMatchObject({ status: 'unknown', tools: [] });
  await expect(review(card(), 'discover')).rejects.toThrow();
  expect(remote).toHaveBeenCalledTimes(5);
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

it('keeps a rotated Context7 session when the read is cancelled during the refresh', async () => {
  writeFileSync(file, declaration.replace(url, context7Resource));
  vi.mocked(context7Login).mockResolvedValueOnce('session');
  vi.mocked(context7Access).mockResolvedValueOnce({ bearer: 'test-bearer' });
  remote.mockResolvedValue(inventory);
  await authenticate('signIn');
  await approve();
  remote.mockClear();
  const started = deferred<void>();
  const refresh = deferred<{ bearer: string; updated: string }>();
  // Like the real exchange, an aborted request loses the provider's answer.
  const access = vi.mocked(context7Access).mockClear().mockImplementationOnce((_, signal) => {
    started.resolve();
    return Promise.race([refresh.promise, new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })]);
  });
  const controller = new AbortController();
  const subject: ToolSubject = { session, account, threadId: randomUUID(), role: 'chat', area: 'mcp' };
  const operation = provider.operations(subject).find(tool => tool.description.name === read)!;
  const cancelled = Promise.resolve(operation.run(args, { subject, signal: controller.signal, decision: 'allow',
    check: () => controller.signal.throwIfAborted() }));
  await started.promise;
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ reason: 'cancelled' });
  // Exit waits for the provider's answer, then for the vault.
  const put = vi.spyOn(vault, 'put');
  const drained = provider.drain().then(() => expect(put).toHaveBeenCalledOnce());
  refresh.resolve({ bearer: 'renewed', updated: 'rotated' });
  await drained;
  access.mockResolvedValueOnce({ bearer: 'next' });
  remote.mockResolvedValueOnce(inventory).mockResolvedValueOnce(result);
  expect(await connect().call()).toMatchObject({ untrustedText: 'Example library' });
  expect(access.mock.calls.map(([record]) => record)).toEqual(['session', 'rotated']);
  expect(remote.mock.calls.map(([, credential]) => credential)).toEqual([{ context7: 'next' }, { context7: 'next' }]);
});

it('expires a blocked Context7 rotation and a queued read without resuming either after the keyring unlocks', async () => {
  writeFileSync(file, declaration.replace(url, context7Resource));
  vi.mocked(context7Login).mockResolvedValueOnce('session');
  vi.mocked(context7Access).mockResolvedValueOnce({ bearer: 'test-bearer' });
  remote.mockResolvedValue(inventory);
  await authenticate('signIn');
  await approve();
  remote.mockClear();
  const access = vi.mocked(context7Access).mockClear().mockResolvedValue({ bearer: 'renewed', updated: 'rotated' });
  const resolve = vi.spyOn(vault, 'resolve');
  const blocked = deferred<string>();
  const put = vi.spyOn(vault, 'put').mockReturnValueOnce(blocked.promise);
  const refused = vi.fn();
  function request() {
    const subject: ToolSubject = { session, account, threadId: randomUUID(), role: 'chat', area: 'mcp' };
    const operation = provider.operations(subject).find(tool => tool.description.name === read)!;
    const signal = new AbortController().signal;
    const result = operation.run(args, { subject, signal, decision: 'allow', check: () => signal.throwIfAborted() });
    void Promise.resolve(result).catch(refused);
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    request();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(put).toHaveBeenCalledOnce();
    request();
    await vi.advanceTimersByTimeAsync(18_999);
    expect(refused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refused).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused.mock.calls).toMatchObject([[{ reason: 'credentialStore' }], [{ reason: 'credentialStore' }]]);
  } finally {
    blocked.resolve('stored');
    vi.useRealTimers();
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(resolve).toHaveBeenCalledOnce();
  expect(access).toHaveBeenCalledOnce();
  expect(remote).not.toHaveBeenCalled();
});

async function configureProxy(server: string, value: string, scheme: 'raw' | 'bearer' = 'raw') {
  const target = 'https://proxy.example.invalid/' + server + '/mcp';
  writeFileSync(join(home, 'mcp', server + '.toml'), [
    '[mcp_servers.' + server + ']', 'url="' + target + '"', '[mcp_servers.' + server + '.flow]',
    'header="x-litellm-api-key"', 'header_scheme="' + scheme + '"', 'token="' + headerSecret(server, target, scheme) + '"',
  ].join('\n'));
  rmSync(file);
  const { mcpHeader: resolve } = await vi.importActual<{ mcpHeader: typeof mcpHeader }>('./mcp-headers');
  vi.mocked(mcpHeader).mockImplementation((source, user, vault, discover, check, signal) =>
    resolve(source, user, vault, discover, check, signal, home));
  const path = scheme === 'raw' ? 'secrets/perry-mcp.key' : 'secrets/perry-opencode.key';
  const prefix = scheme === 'raw' ? '' : 'Bearer ';
  const mcp = { [server]: { url: target, headers: { 'x-litellm-api-key': prefix + '{file:' + path + '}' } } };
  mkdirSync(join(home, 'secrets'));
  writeFileSync(join(home, 'opencode.json'), JSON.stringify({ mcp }), { mode: 0o600 });
  const fileKey = join(home, path);
  writeFileSync(fileKey, value, { mode: 0o600 });
  return { target, fileKey, header: prefix + value };
}

it.each([
  { server: 'April', tool: 'list_namespaces', input: {}, text: 'Product reports' },
  { server: 'Figma', tool: 'figma_search', input: { query: 'billing' }, text: 'Billing screen' },
  { server: 'blink_mcp', tool: 'list_spaces', input: {}, text: 'Help center' },
  { server: 'confluence', tool: 'get_page', input: { page_id: '42' }, text: 'Onboarding guide' },
  { server: 'it_knowledgebase', tool: 'search_docs', input: { query: 'VPN' }, text: 'VPN setup' },
  { server: 'jira', tool: 'get_issue', input: { issue_key: 'DEMO-1' }, text: 'Fix invoice layout' },
  { server: 'litellm', tool: 'sentry_list_projects', input: {}, text: 'checkout-api' },
  { server: 'sentry', tool: 'list_projects', input: {}, text: 'billing-api' },
  { server: 'sl', tool: 'find_service', input: { query: 'checkout' }, text: 'checkout-service' },
  { server: 'stash', tool: 'list_pull_requests', input: { project: 'DEMO', repository: 'api' }, text: 'PR 7' },
  { server: 'tochka_ui', tool: 'docs_list', input: {}, text: 'Button' },
])('reads $server.$tool in chat and workflow after restart with its reviewed key', async ({ server, tool, input, text }) => {
  const { target, fileKey, header } = await configureProxy(server, randomUUID(), server === 'litellm' ? 'bearer' : 'raw');
  const name = server + '-' + tool;
  const required = Object.keys(input);
  const properties = Object.fromEntries(required.map(key => [key, { type: 'string' }]));
  remote.mockImplementation(async (endpoint, key, call) => {
    expect([endpoint, key]).toEqual([target, header]);
    if (!call) return [{ name, inputSchema: { type: 'object', properties, required } }];
    return { content: [{ type: 'text', text }] };
  });
  expect((await approve()).tools).toEqual([tool]);
  rmSync(fileKey);
  const { workflow, step } = await restartWithWorkflow();
  const alias = toolAlias(server.toLowerCase().replaceAll('_', '-'), tool);
  for (const client of [connect(), workflow]) {
    expect(await client.call(alias, input)).toMatchObject({ untrustedText: text, truncated: false });
  }
  db.runs.complete(step.id);
  expect(calls()).toEqual([{ name, arguments: input }, { name, arguments: input }]);
  expect(vi.mocked(mcpHeader).mock.calls.map(([, , , discover]) => discover)).toEqual([true, false, false]);
});

it('retries read-only GitLab calls in chat and workflow after restart without reimporting the LiteLLM key', async () => {
  const { target, fileKey } = await configureProxy('gitlab', 'gateway-credential');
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
  expect(await connect().call(name, input)).toMatchObject({ untrustedText: response, truncated: false });
  rmSync(fileKey);
  const { workflow, step } = await restartWithWorkflow();
  const chat = connect();
  expect(await chat.call(name, input)).toMatchObject({ untrustedText: response, truncated: false });
  await expect(chat.call(toolAlias('gitlab', 'create_merge_request'), {})).rejects.toThrow();
  expect(await workflow.call(name, input)).toMatchObject({ untrustedText: response, truncated: false });
  db.runs.complete(step.id);
  await expect(workflow.call(name, input)).rejects.toThrow();
  expect(calls()).toHaveLength(4);
  await stop();
  records.clear();
  // Even a valid upstream file must not repopulate a lost key without discovery.
  writeFileSync(fileKey, 'gateway-credential', { mode: 0o600 });
  remote.mockClear();
  await start();
  await expect(connect().call(name, input)).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
  expect(vi.mocked(mcpHeader).mock.calls.filter(([, , , discover]) => discover)).toHaveLength(1);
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
  const graph = withoutRemovedSteps(summaryGraph(id, 'billing-api', 'billing'), true);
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
