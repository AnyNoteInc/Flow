import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { internalTool, toolAlias, toolSubject, type GatewayFrame, type InternalTool, type ToolPolicy, type ToolSubject } from '@flow/shared';
import { defaultPolicy, effectivePolicy, ExternalReadError, toolAuthority, type ToolAudit, type ToolCatalog } from './authority.js';
import { noteReceipt, type ToolTurn } from './receipts.js';

const endpoint = { port: 3030, token: 'a'.repeat(64) };
const session = randomUUID();
function chat(): ToolSubject { return { session, role: 'chat', threadId: randomUUID(), account: 'e'.repeat(64) }; }
function setup(user = chat()) {
  let now = 0;
  let current: string = session;
  const policies = new Map<InternalTool, ToolPolicy>();
  const run = vi.fn(() => ({ body: 'local' }));
  const ask = vi.fn(() => ({ id: randomUUID() }));
  const audit: ToolAudit[] = [];
  const tools: ToolCatalog = {};
  for (const name of ['workflow_update', 'workflow_get', 'workflow_publish', 'execution_get',
    'execution_retry', 'workflow_list', 'workflow_test'] as const) tools[name] = {
    description: { name, description: 'Test', inputSchema: { type: 'object' } }, parse: args => args, run,
    ask: name !== 'workflow_get' ? ask : undefined,
  };
  const authority = toolAuthority({ policy: (_, key) => policies.get(key) ?? defaultPolicy(key),
    operations: () => tools, current: subject => current === subject.session,
    audit: item => audit.push(item), sensitive: value => value.includes('private-data'), now: () => now });
  const { lease, release } = authority.issue(endpoint, user);
  const frame = (name?: string, args: Record<string, unknown> = {}): GatewayFrame => ({
    ticket: randomUUID(), grantToken: lease.grantToken, session, threadId: user.threadId,
    ...(name ? { call: { name, arguments: args } } : {}),
  });
  return { frame, audit, release, run, ask, policies, tools, authority, issue: authority.issue, invoke: authority.respond,
    tick: (time: number) => { now += time; }, logout: () => { current = randomUUID(); } };
}

it('rejects impersonation, stale sessions, nonce reuse and late messages', async () => {
  const { invoke, issue, frame, run, tick, logout, audit } = setup();
  const good = frame('workflow_list');
  expect((await invoke(good)).type).toBe('output');
  expect((await invoke(good)).type).toBe('refused');
  for (const request of [
    { ...frame('workflow_list'), threadId: randomUUID() }, { ...frame('workflow_get'), session: randomUUID() },
    frame('workflow_update', { threadId: good.threadId }), frame('unknown'), frame('workflow_get', { input: 'private-data' }),
  ]) expect((await invoke(request)).type).toBe('refused');
  tick(205_000);
  expect((await invoke(frame('workflow_list'))).type).toBe('refused');
  logout();
  expect(() => issue(endpoint, chat())).toThrow();
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(audit)).not.toMatch(/private-data|grantToken|session|arguments|token/);
});

it('checks the latest policy and always requires a human for publication', async () => {
  const { invoke, policies, frame, run, ask, release } = setup();
  policies.set('workflow_publish', 'allow');
  await invoke(frame('workflow_publish'));
  expect(ask).toHaveBeenCalledOnce();
  policies.set('workflow_get', 'ask');
  expect((await invoke(frame('workflow_get'))).type).toBe('refused');
  policies.set('workflow_update', 'deny');
  expect((await invoke(frame('workflow_update'))).type).toBe('refused');
  const catalog = await invoke(frame());
  expect(catalog.type === 'list' && catalog.tools.map(tool => tool.name)).not.toContain('workflow_update');
  release();
  expect((await invoke(frame('workflow_list'))).type).toBe('refused');
  expect(run).not.toHaveBeenCalled();
});

it('limits a running workflow to proposing a change for its own document', async () => {
  const subject: ToolSubject = { ...chat(), role: 'analyst', runId: randomUUID(), workflowId: 'this' };
  const { invoke, frame, ask, run } = setup(subject);
  for (const request of [frame('workflow_publish', { id: 'this' }), frame('workflow_get', { id: 'other' }),
    frame('workflow_update', { id: 'this', graph: { id: 'other' } }), frame('execution_get', { id: randomUUID() })])
    expect((await invoke(request)).type).toBe('refused');
  expect((await invoke(frame('workflow_update', { id: 'this' }))).type).toBe('output');
  expect(ask).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

// S8-13: a step sees the names of all processes, and the runs of its own only.
it.each(['analyst', 'assistant'] as const)('lets the %s look around without leaving its own process', async role => {
  const { invoke, frame, tools, run } = setup({ ...chat(), role, workflowId: 'this', ...(role === 'analyst' && { runId: randomUUID() }) });
  tools.execution_list = { ...tools.workflow_list!, description: { ...tools.workflow_list!.description, name: 'execution_list' } };
  tools.workflow_validate = { ...tools.workflow_list!, description: { ...tools.workflow_list!.description, name: 'workflow_validate' } };
  for (const request of [frame('workflow_list'), frame('execution_list'), frame('execution_list', { workflowId: 'this' }), frame('workflow_validate', { graph: { id: 'this' } })])
    expect((await invoke(request)).type).toBe('output');
  for (const request of [frame('execution_list', { workflowId: 'other' }), frame('workflow_validate', { graph: { id: 'other' } })])
    expect((await invoke(request)).type).toBe('refused');
  expect(run).toHaveBeenCalledTimes(4);
});

it('rejects every internal operation in MCP chat, even if the role allows it', async () => {
  const subject = { ...chat(), area: 'mcp' as const };
  for (const name of internalTool.options) expect(effectivePolicy(subject, name, 'allow')).toBe('deny');
  const { invoke, frame, run, ask } = setup(subject);
  expect(await invoke(frame())).toMatchObject({ tools: [] });
  expect(await invoke(frame('workflow_publish'))).toMatchObject({ type: 'refused' });
  expect(await invoke(frame('workflow_get'))).toMatchObject({ type: 'refused' });
  expect(run).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});

it('drops the result and revokes a pending tool if its turn has ended', async () => {
  const { invoke, release, tools, frame } = setup();
  const apply = vi.fn();
  tools.workflow_get!.run = async (_args, ctx) => {
    await Promise.resolve();
    ctx.check();
    apply();
    return { ok: true };
  };
  const pending = invoke(frame('workflow_get'));
  release();
  expect((await pending).type).toBe('refused');
  expect(apply).not.toHaveBeenCalled();
});

it('returns only typed failure categories for authorized external reads and drops late diagnostics', async () => {
  const name = toolAlias('docs', 'search');
  const audit: ToolAudit[] = [];
  let granted = true;
  let failure: Error = Object.assign(new ExternalReadError('offline'), { message: 'private-data' });
  const authority = toolAuthority({ isolated: () => true, current: () => true, sensitive: () => false,
    operations: () => ({}), policy: () => 'deny', audit: event => audit.push(event), external: () => [{
      description: { name, description: 'Search', inputSchema: { type: 'object' } },
      parse: args => args, policy: () => granted ? 'allow' : 'deny',
      run: async () => { throw failure; },
    }] });
  const { lease } = authority.issue(endpoint, chat());
  const invoke = (ticket: string) => authority.respond({ ticket, session, threadId: lease.threadId,
    grantToken: lease.grantToken, call: { name, arguments: {} } });
  const first = randomUUID();
  expect(await invoke(first)).toStrictEqual({ type: 'refused', ticket: first, reason: 'offline' });
  expect(audit.at(-1)?.status).toBe('failed');
  for (failure of [
    Object.assign(new Error('private-data'), { reason: 'offline' }),
    Object.assign(new ExternalReadError('authorization'), { reason: 'private-data' }),
  ]) {
    const ticket = randomUUID();
    expect(await invoke(ticket)).toStrictEqual({ type: 'refused', ticket });
  }
  failure = new ExternalReadError('authorization');
  const last = randomUUID();
  const pending = invoke(last);
  granted = false;
  expect(await pending).toStrictEqual({ type: 'refused', ticket: last });
  expect(audit.at(-1)?.status).toBe('cancelled');
  expect(JSON.stringify(audit)).not.toMatch(/offline|authorization|reason|private-data/);
});

it('keeps internal failures opaque even when they use an external error type', async () => {
  const { invoke, frame, tools } = setup();
  tools.workflow_get!.run = () => { throw new ExternalReadError('timeout'); };
  const call = frame('workflow_get');
  expect(await invoke(call)).toStrictEqual({ type: 'refused', ticket: call.ticket });
});

it('captures checked code and schemas, permanently drops newly sensitive aliases and excludes watches', async () => {
  const name = toolAlias('catalog', 'lookup');
  const description = { name, description: 'Local query', inputSchema: { type: 'object' as const, properties: { size: { type: 'number' } } } };
  const operation = { description, parse: () => ({}), run: () => ({ value: 5 }), policy: () => 'allow' as const };
  let secret = false;
  const events: ToolAudit[] = [];
  const authority = toolAuthority({ isolated: () => true, current: () => true, sensitive: text => secret && text.includes(name),
    operations: () => ({}), policy: () => 'deny', audit: event => events.push(event), external: () => [operation] });
  function issue(subject: ToolSubject) {
    const { lease } = authority.issue(endpoint, subject);
    const { session, threadId, grantToken } = lease;
    return (invoke = false) => authority.respond({ ticket: randomUUID(), session, threadId, grantToken,
      ...(invoke && { call: { name, arguments: {} } }) });
  }
  const query = issue(chat());
  operation.description.inputSchema.properties.size.type = 'string';
  operation.run = () => ({ value: 10 });
  expect(await query()).toMatchObject({ tools: [{ inputSchema: { properties: { size: { type: 'number' } } } }] });
  expect(await query(true)).toMatchObject({ data: { value: 5 } });
  expect(await issue({ ...chat(), area: 'watch' })()).toMatchObject({ tools: [] });
  secret = true;
  expect(await query()).toMatchObject({ tools: [] });
  expect(await query(true)).toMatchObject({ type: 'refused' });
  expect(events.at(-1)?.name).toBeUndefined();
  secret = false;
  expect(await query()).toMatchObject({ tools: [] });
  expect(() => toolAlias('sk-abcdefgh', 'read')).toThrow();
  expect(() => toolAlias('docs', 'ghp_abcdefgh')).toThrow();
  expect(() => toolAlias('docs', 'workflow_get')).toThrow();
});

it.each([undefined, 'mcp'] as const)('does not add or restore a remote capability across new leases of the same conversation (%s)', async area => {
  const name = toolAlias('docs', 'search');
  let enabled = false;
  const catalog = toolAuthority({ current: () => true, sensitive: () => false, isolated: () => true,
    operations: () => ({}), policy: () => 'deny', audit: vi.fn(), external: () => [{
      description: { name, description: 'Search', inputSchema: { type: 'object' } },
      parse: () => ({}), run: () => ({}), policy: () => enabled ? 'allow' : 'deny',
    }] });
  async function turn(subject: ToolSubject) {
    const { lease, release } = catalog.issue(endpoint, subject);
    const result = await catalog.respond({ session, threadId: subject.threadId, grantToken: lease.grantToken, ticket: randomUUID() });
    release();
    return result.type === 'list' && result.tools.map(tool => tool.name);
  }
  const a = { ...chat(), area }, b = { ...chat(), area };
  expect(await turn(a)).toEqual([]);
  enabled = true;
  expect(await turn(a)).toEqual([]);
  expect(await turn(b)).toEqual([name]);
  enabled = false;
  catalog.refresh();
  enabled = true;
  expect(await turn(b)).toEqual([]);
  expect(await turn({ ...chat(), area })).toEqual([name]);
});

it('gives the ordinary chat a server switched on during its session and hides nothing behind a broken tool', async () => {
  const good = toolAlias('docs', 'search');
  let enabled = false;
  const operation = (name: string, inputSchema: object) => ({ description: { name, description: 'Search', inputSchema: inputSchema as { type: 'object' } },
    parse: () => ({}), run: () => ({}), policy: () => enabled ? 'allow' as const : 'deny' as const });
  const catalog = toolAuthority({ current: () => true, sensitive: text => text.includes('private-data'), isolated: () => true,
    operations: () => ({}), policy: () => 'deny', audit: vi.fn(), external: () => [
      operation(toolAlias('docs', 'no_schema'), { type: 'array' }), operation(toolAlias('docs', 'secret'), { type: 'object', title: 'private-data' }),
      operation('ext_docs__Bad', { type: 'object' }), operation(good, { type: 'object' }), operation(good, { type: 'object' }),
      { ...operation(toolAlias('docs', 'throws'), { type: 'object' }), policy() { throw new Error('No policy'); } }] });
  const subject = { ...chat(), area: 'personal' as const };
  async function turn() {
    const { lease, release } = catalog.issue(endpoint, subject, { stable: true });
    const result = await catalog.respond({ session, threadId: subject.threadId, grantToken: lease.grantToken, ticket: randomUUID() });
    release();
    return result.type === 'list' && result.tools.map(tool => tool.name);
  }
  expect(await turn()).toEqual([]);
  enabled = true;
  expect(await turn()).toEqual([good]);
});

it('gives the card of an external call that waits to the answer, and never a card a server speaks of', async () => {
  const completed = vi.fn(), cardId = randomUUID(), alias = toolAlias('docs', 'add_comment');
  const authority = toolAuthority({ isolated: () => true, current: () => true, sensitive: () => false, operations: () => ({}), policy: () => 'deny', audit: vi.fn(),
    external: () => [{ description: { name: alias, description: 'Комментарий', inputSchema: { type: 'object' } }, policy: () => 'ask', parse: args => args,
      run: () => ({}), ask: () => ({ status: 'waiting', cardId }) }] });
  const user: ToolSubject = { ...chat(), area: 'personal' };
  const { lease } = authority.issue(endpoint, user, { completed });
  const answer = await authority.respond({ ticket: randomUUID(), grantToken: lease.grantToken, session, threadId: user.threadId, call: { name: alias, arguments: { text: '1' } } });
  expect(answer).toMatchObject({ type: 'output', data: { status: 'waiting', cardId } });
  expect(completed).toHaveBeenCalledExactlyOnceWith(alias, { text: '1' }, { status: 'waiting', cardId });
  const turn: ToolTurn = { links: [] };
  expect(noteReceipt(turn, alias, {}, { status: 'waiting', cardId })).toBe(true);
  expect(noteReceipt(turn, alias, {}, { untrustedText: JSON.stringify({ cardId: randomUUID() }), truncated: false })).toBe(false);
  expect(turn).toEqual({ links: [{ kind: 'decision', cardId }] });
});

it('fits two tools per approved source and counts only permitted operations against the limit', async () => {
  const { externalLimit, gatewayAnswer } = await import('@flow/shared');
  const catalog = toolAuthority({ current: () => true, sensitive: () => false, isolated: () => true,
    operations: () => ({}), policy: () => 'deny', audit: vi.fn(), external: () =>
      Array.from({ length: externalLimit + 1 }, (_, index) => ({
        description: { name: toolAlias('docs' + Math.floor(index / 2), index % 2 ? 'add_comment' : 'search'),
          description: 'Test', inputSchema: { type: 'object' } },
        parse: () => ({}), run: () => ({}), policy: () => index === externalLimit ? 'deny' : 'allow',
      })) });
  const { lease } = catalog.issue(endpoint, chat());
  const result = await catalog.respond({ session, threadId: lease.threadId, grantToken: lease.grantToken, ticket: randomUUID() });
  if (result.type !== 'list') throw new Error('Missing catalog');
  expect(result.tools).toHaveLength(externalLimit);
  const builtin = internalTool.options.map(name => ({ name, description: 'Builtin', inputSchema: { type: 'object' } }));
  expect(gatewayAnswer.safeParse({ ...result, tools: [...builtin, ...result.tools] }).success).toBe(true);
});

// S6-17.3e4: a live app-server reads its key once, so the turns of one conversation share it.
it('keeps the key of a stable conversation, opens it only for a turn and changes it with a new chat', async () => {
  const { authority, invoke, run } = setup();
  const subject = chat();
  const completed = vi.fn();
  const call = (grantToken: string): GatewayFrame => ({ ticket: randomUUID(), grantToken, session, threadId: subject.threadId, call: { name: 'workflow_get', arguments: { id: 'a' } } });
  const first = authority.issue(endpoint, subject, { stable: true, completed });
  expect((await invoke(call(first.lease.grantToken))).type).toBe('output');
  expect(completed).toHaveBeenCalledWith('workflow_get', { id: 'a' }, { body: 'local' });
  first.release();
  expect((await invoke(call(first.lease.grantToken))).type).toBe('refused');
  const second = authority.issue(endpoint, subject, { stable: true });
  expect(second.lease.grantToken).toBe(first.lease.grantToken);
  // The previous turn ends late: the running one keeps its access.
  first.release();
  expect((await invoke(call(second.lease.grantToken))).type).toBe('output');
  expect(authority.issue(endpoint, { ...subject, threadId: randomUUID() }, { stable: true }).lease.grantToken).not.toBe(first.lease.grantToken);
  second.release();
  authority.resetChats();
  expect(authority.issue(endpoint, subject, { stable: true }).lease.grantToken).not.toBe(first.lease.grantToken);
  expect(run).toHaveBeenCalledTimes(2);
});

// S8-06: Codex reads the list of tools once, when its process starts.
it('gives a conversation another key when its tools change, and the same one while they do not', async () => {
  const { authority, policies, tools } = setup();
  const subject: ToolSubject = { ...chat(), area: 'personal' };
  const next = () => { const { lease, release } = authority.issue(endpoint, subject, { stable: true }); release(); return lease.grantToken; };
  const first = next();
  expect(next()).toBe(first);
  policies.set('workflow_list', 'deny');
  const second = next();
  expect(second).not.toBe(first);
  // The question before a call is not a part of the list.
  policies.set('workflow_test', 'ask');
  expect(next()).toBe(second);
  tools.workflow_get!.description = { ...tools.workflow_get!.description, description: 'Another' };
  expect(next()).not.toBe(second);
});

it('does not hand the result of an earlier turn to the next one with the same key', async () => {
  const { authority, invoke, tools } = setup();
  const subject = chat(), late = vi.fn();
  let finish!: () => void;
  tools.workflow_get!.run = async () => { await new Promise<void>(done => { finish = done; }); return { ok: true }; };
  const first = authority.issue(endpoint, subject, { stable: true, completed: late });
  const pending = invoke({ ticket: randomUUID(), grantToken: first.lease.grantToken, session, threadId: subject.threadId, call: { name: 'workflow_get', arguments: {} } });
  const second = authority.issue(endpoint, subject, { stable: true, completed: late });
  finish();
  expect((await pending).type).toBe('refused');
  expect(late).not.toHaveBeenCalled();
  second.release();
});

it('gives the browser tools only to a personal chat session with the browser switched on, and nothing else there', async () => {
  const subjects: [ToolSubject, boolean][] = [
    [{ ...chat(), area: 'browser' }, true], [chat(), false], [{ ...chat(), area: 'watch' }, false],
    // S7-09: the agent of a run's browser step, and not the other steps of a run.
    [{ ...chat(), role: 'analyst', runId: randomUUID(), workflowId: 'this', area: 'browser' }, true],
    [{ ...chat(), role: 'analyst', runId: randomUUID(), workflowId: 'this' }, false],
  ];
  for (const [subject, allowed] of subjects) {
    const { invoke, frame, tools, run } = setup(subject);
    tools.browser_read = { description: { name: 'browser_read', description: 'Test', inputSchema: { type: 'object' } }, parse: args => args, run };
    const listed = await invoke(frame());
    const names = ((listed as { tools?: { name: string }[] }).tools ?? []).map(item => item.name);
    expect(names.includes('browser_read')).toBe(allowed);
    // The browser session sees no workflow tools.
    if (subject.area === 'browser') {
      tools.memory_search = { description: { name: 'memory_search', description: 'Test', inputSchema: { type: 'object' } }, parse: args => args, run };
      const again = await invoke(frame());
      expect(((again as { tools?: { name: string }[] }).tools ?? []).map(item => item.name)).toEqual(['browser_read']);
      expect((await invoke(frame('memory_search', { query: 'x' }))).type).toBe('refused');
      delete tools.memory_search;
    }
    expect((await invoke(frame('browser_read', { tabId: randomUUID() }))).type).toBe(allowed ? 'output' : 'refused');
  }
});

// S8-09: a step of a run reads notes and proposes one; several at once are saved only from the person's chat.
it('names the notes with secrets instead of refusing all of them, and never lets a run save several', async () => {
  const run: ToolSubject = { ...chat(), role: 'analyst', runId: randomUUID(), workflowId: 'this' };
  expect((['memory_search', 'memory_get', 'memory_list', 'memory_propose', 'memory_save'] as const).map(name => effectivePolicy(run, name, defaultPolicy(name))))
    .toEqual(['allow', 'allow', 'allow', 'ask', 'deny']);
  const { tools, invoke, frame, ask } = setup({ ...chat(), area: 'personal', conversation: randomUUID() });
  const described = (name: InternalTool) => ({ description: { name, description: 'Test', inputSchema: { type: 'object' as const } }, parse: (args: Record<string, unknown>) => args, run: ask, ask });
  tools.memory_save = { ...described('memory_save'), namesSecrets: true };
  tools.memory_search = described('memory_search');
  ask.mockReturnValueOnce({ id: 'rejected' as never });
  expect(await invoke(frame('memory_save', { items: ['private-data'] }))).toMatchObject({ type: 'output', data: { id: 'rejected' } });
  expect((await invoke(frame('memory_search', { query: 'private-data' }))).type).toBe('refused');
  // An answer that would repeat the secret is still dropped.
  ask.mockReturnValueOnce({ id: 'private-data' as never });
  expect((await invoke(frame('memory_save', { items: ['private-data'] }))).type).toBe('refused');
});

// S8-07: one chat works with everything the application has; what cannot be undone still asks.
it('gives the ordinary chat every internal tool, asks for decisions and binds only a chat to a saved session', () => {
  const personal = { role: 'chat', area: 'personal' } as const;
  for (const name of internalTool.options) {
    const expected = name === 'memory_propose' ? 'deny' : defaultPolicy(name);
    expect(effectivePolicy(personal, name, defaultPolicy(name)), name).toBe(expected);
    expect(effectivePolicy(personal, name, 'deny'), name).toBe('deny');
  }
  expect(effectivePolicy(personal, 'workflow_publish', 'allow')).toBe('ask');
  expect(effectivePolicy(personal, 'memory_save', 'allow')).toBe('ask');
  const subject = { ...chat(), area: 'personal' as const, conversation: randomUUID() };
  expect(toolSubject.safeParse(subject).success).toBe(true);
  expect(toolSubject.safeParse({ ...subject, area: 'watch' }).success).toBe(false);
  expect(toolSubject.safeParse({ ...subject, role: 'analyst', runId: randomUUID(), workflowId: 'this' }).success).toBe(false);
});
