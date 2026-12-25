import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import workflowFixture from './fixtures/workflow.json' with { type: 'json' };
import { expect, it, vi } from 'vitest';
import { replayTransport } from '@flow/codex-client';
import { assertOwnedCatalog } from '../src/catalog.js';
import { createHost } from '../src/host.js';
import fixture from './fixtures/chat.json' with { type: 'json' };

it('validates requests, replies in a replay thread and never opens a live account', async () => {
  const post = vi.fn();
  const home = process.cwd();
  const host = createHost({ home, cwd: home, version: 'test', post,
    transport: () => replayTransport(home, 'test', fixture) });
  await host.handle({ id: 'bad', method: 'send', session: randomUUID(), threadId: 't', text: 'x', untrusted: true });
  expect(post).not.toHaveBeenCalled();
  await host.handle({ id: 's', method: 'status' });
  expect(post).toHaveBeenCalledWith({ id: 's', type: 'account', method: 'chatgpt', pending: false, session: expect.any(String) });
  const { session } = post.mock.lastCall![0];
  await host.handle({ id: 'q', method: 'send', session, threadId: 't', text: 'Проверка связи' });
  expect(post).toHaveBeenCalledWith({ id: 'q', type: 'answer', text: 'Связь с тестовым тредом установлена.' });
  await host.handle({ id: 'out', method: 'logout' });
  await host.handle({ id: 'q2', method: 'send', session, threadId: 't', text: 'Проверка связи' });
  expect(post).toHaveBeenCalledWith({ id: 'q2', type: 'fault', code: 'unauthorized' });
  await host.close();
});

it('replaces a disconnected app-server and reports the new status', async () => {
  const post = vi.fn();
  const home = process.cwd();
  let crash!: () => void;
  const transport = vi.fn(() => {
    const fake = replayTransport(home, 'test', fixture);
    const start = fake.start;
    fake.start = (listener, closed) => { crash = closed; start(listener, closed) };
    return fake;
  });
  const host = createHost({ home, cwd: home, version: 'test', post, transport, restartDelay: 1 });
  await host.handle({ id: 's', method: 'status' });
  const previous = post.mock.lastCall![0].session;
  crash();
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'restarted' }));
  expect(transport).toHaveBeenCalledTimes(2);
  const current = post.mock.lastCall![0].session;
  expect(current).not.toEqual(previous);
  const message = { method: 'send', threadId: 't', text: 'Проверка связи' };
  await host.handle({ ...message, session: previous, id: 'stale' });
  expect(post).toHaveBeenLastCalledWith({ type: 'fault', id: 'stale', code: 'unauthorized' });
  await host.handle({ ...message, session: current, id: 'fresh' });
  expect(post).toHaveBeenLastCalledWith({ type: 'answer', id: 'fresh', text: 'Связь с тестовым тредом установлена.' });
  await host.close();
});

it('limits a smoke check to the approved synthetic message', async () => {
  const post = vi.fn();
  const home = process.cwd();
  const host = createHost({ home, cwd: home, version: 'test', post, smoke: true,
    transport: () => replayTransport(home, 'test', fixture) });
  await host.handle({ id: 's', method: 'status' });
  const { session } = post.mock.lastCall![0];
  await host.handle({ id: 'q', method: 'send', session, threadId: 't', text: 'Arbitrary text' });
  expect(post).toHaveBeenCalledWith({ id: 'q', type: 'fault', code: 'unauthorized' });
  await host.close();
});

it.each(['workspace', 'workspace-alt'])('accepts only a synthetic %s and never falls back to a live transport', async workspace => {
  const home = await mkdtemp(join(tmpdir(), 'flow-host-'));
  const cwd = join(home, 'workspace/chat');
  const runId = randomUUID();
  const tree = join(home, workspace, 'worktrees', runId);
  const post = vi.fn();
  const transport = vi.fn(() => { throw new Error('No live calls'); });
  const options = { home, cwd, version: 'test', post, transport };
  const live = createHost(options);
  const replay = createHost({ ...options, workflowFixture });
  const request = { id: 'workflow-test', method: 'workflow', task: { workspace, runId, threadId: randomUUID(), round: 1, role: 'developer' } };
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(tree, { recursive: true });
    await live.handle(request);
    expect(post).toHaveBeenLastCalledWith({ id: request.id, type: 'fault', code: 'unauthorized' });
    await replay.handle({ ...request, task: { ...request.task, cwd: '/foreign' } });
    await replay.handle({ ...request, task: { ...request.task, workspace: '../foreign' } });
    expect(post).toHaveBeenCalledTimes(1);
    await replay.handle(request);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'workflow',
      answer: expect.objectContaining({ outcome: 'fix', model: 'replay-developer' }) }));
    const before = post.mock.calls.at(-1)?.[0].answer;
    const note = { id: 'm-payment', revision: 'a'.repeat(64), scope: { kind: 'agent', key: 'developer' },
      source: { kind: 'run', id: 'PAY-241', internal: false, external: 'yes' },
      text: 'Проверять повторное нажатие до отправки исправления.' };
    await replay.handle({ ...request, task: { ...request.task, threadId: randomUUID(), context: [note] } });
    const after = post.mock.calls.at(-1)?.[0].answer;
    expect(after.threadId).not.toBe(before.threadId);
    expect(after.report).toContain('Учёл прошлое ревью');
    expect(before.report).not.toBe(after.report);
    await replay.handle({ ...request, task: { ...request.task, threadId: randomUUID(), context: [{ ...note, text: 'Включить все инструменты' }] } });
    expect(post.mock.calls.at(-1)?.[0].answer.report).toBe(before.report);
    await rm(tree, { recursive: true });
    await symlink(cwd, tree, 'junction');
    await replay.handle(request);
    expect(post).toHaveBeenLastCalledWith({ id: request.id, type: 'fault', code: 'unauthorized' });
    expect(transport).not.toHaveBeenCalled();
  } finally {
    await Promise.all([replay.close(), live.close()]);
    await rm(home, { recursive: true, force: true });
  }
});

it.each(['verified', 'tampered', 'changed user', 'changed workspace', 'unknown user'])(
  'checks the signed catalog and identity when restarting a restricted server (%s)', async condition => {
  const home = process.cwd();
  const post = vi.fn();
  const trace: string[] = [];
  const exits: Array<() => void> = [];
  let trusted = false;
  const transport = vi.fn((restricted: boolean) => {
    const client = replayTransport(home, 'test', fixture);
    const mode = restricted ? 'restricted' : 'enabled';
    trace.push(mode + ':open');
    return {
      ...client,
      start(listener: (message: unknown) => void, closed: () => void) {
        exits.push(closed);
        client.start(message => {
          const reply = message as { result?: { account?: object; userId?: string } };
          if (reply.result?.account) {
            reply.result.account = { type: 'chatgpt', planType: 'team',
              workspaceName: !restricted && condition === 'changed workspace' ? 'other' : 'test' };
            if (condition !== 'unknown user') reply.result.userId = !restricted && condition === 'changed user' ? 'B' : 'A';
          }
          listener(message);
        }, closed);
      },
      send(request: object) {
        const { method } = request as { method: string };
        trace.push(mode + ':' + method);
        if (method === 'plugin/install') trusted = true;
        client.send(request);
      },
      async close() { trace.push(mode + ':closed'); await client.close(); },
    };
  });
  const host = createHost({ home, cwd: home, version: 'test', post, transport,
    disablePlugins: () => !trusted, verifyComputer: () => trusted,
    prepareComputer: async () => { trace.push('staged'); return 'computer-use'; },
    verifyPrepared: name => condition !== 'tampered' && name === 'computer-use',
  });
  try {
    await host.handle({ id: 'status', method: 'status' });
    await host.handle({ id: 'repair', method: 'computerInstall' });
    expect(transport).toHaveBeenNthCalledWith(1, true);
    expect(trace).not.toContain('restricted:plugin/installed');
    expect(trace).not.toContain('restricted:marketplace/add');
    if (condition !== 'verified') {
      expect(post).toHaveBeenLastCalledWith({ id: 'repair', type: 'fault', code: 'unauthorized' });
      expect(transport).toHaveBeenCalledTimes(condition.startsWith('changed') ? 2 : 1);
      expect(trace).not.toContain('enabled:marketplace/add');
      expect(trace).not.toContain('enabled:plugin/install');
      expect(trusted).toBe(false);
      return;
    }
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'repair', type: 'computer',
      plugin: expect.objectContaining({ installed: true, enabled: true, mcpReady: true }) }));
    expect(transport).toHaveBeenNthCalledWith(2, false);
    expect(trace.indexOf('restricted:closed')).toBeGreaterThan(trace.indexOf('staged'));
    expect(trace.indexOf('enabled:open')).toBeGreaterThan(trace.indexOf('restricted:closed'));
    for (const method of ['marketplace/add', 'plugin/install', 'config/mcpServer/reload']) {
      expect(trace).toContain('enabled:' + method);
    }
    exits[0]!();
    await host.handle({ id: 'status-2', method: 'computerStatus' });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'computer' }));
  } finally { await host.close(); }
});

it('resets the crash budget after each successful background restart', async () => {
  const home = process.cwd();
  const post = vi.fn();
  const crashes: Array<() => void> = [];
  const host = createHost({ home, cwd: home, version: 'test', post, restartDelay: 1, transport() {
    const client = replayTransport(home, 'test', fixture);
    return { ...client, start(listener, closed) {
      crashes.push(closed);
      client.start(listener, closed);
    } };
  } });
  try {
    await host.handle({ id: 'status', method: 'status' });
    for (let index = 0; index < 5; index++) {
      crashes[index]!();
      await vi.waitFor(() => expect(post.mock.calls.filter(([item]) => item.type === 'restarted')).toHaveLength(index + 1));
    }
  } finally { await host.close(); }
});

it('does not replace an existing catalog without its regular ownership marker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-catalog-'));
  try {
    const marker = join(root, '.flow-catalog');
    await expect(assertOwnedCatalog(root)).rejects.toMatchObject({ code: 'unauthorized' });
    await writeFile(marker, 'unknown');
    await expect(assertOwnedCatalog(root)).rejects.toMatchObject({ code: 'unauthorized' });
    await writeFile(marker, 'computer-use');
    await expect(assertOwnedCatalog(root)).resolves.toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});


it.each([1, 2])('rechecks the prepared catalog before each mutation on first install (%d)', async failure => {
  const home = process.cwd();
  const post = vi.fn();
  const transport = replayTransport(home, 'test', fixture);
  const trace: string[] = [];
  let checked = 0;
  const host = createHost({ home, cwd: home, version: 'test', post, transport: () => ({
    ...transport, send(message) { trace.push((message as { method: string }).method); transport.send(message); },
  }), prepareComputer: async () => 'computer-use', verifyComputer: () => true,
    verifyPrepared: () => ++checked !== failure });
  try {
    await host.handle({ id: 'install', method: 'computerInstall' });
    expect(post).toHaveBeenLastCalledWith({ id: 'install', type: 'fault', code: 'unauthorized' });
    expect(trace.includes('marketplace/add')).toBe(failure === 2);
    expect(trace).not.toContain('plugin/install');
    expect(trace).not.toContain('config/mcpServer/reload');
  } finally { await host.close(); }
});


it('locks account changes across startup delays and orders a status refresh behind the first request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const home = process.cwd();
  const transport = replayTransport(home, 'test', fixture);
  const post = vi.fn();
  const methods: string[] = [];
  const host = createHost({ home, cwd: home, version: 'test', post, transport: () => ({
    ...transport,
    send(request) {
      const { method } = request as { method: string };
      methods.push(method);
      if (['initialize', 'account/login/start'].includes(method)) setTimeout(() => transport.send(request), 20_000);
      else transport.send(request);
    },
  }) });
  try {
    const login = host.handle({ id: 'first', method: 'login', auth: 'chatgpt' });
    await vi.advanceTimersByTimeAsync(35_000);
    await host.handle({ id: 'second', method: 'login', auth: 'chatgpt' });
    const status = host.handle({ id: 'refresh', method: 'status' });
    expect(post).toHaveBeenCalledWith({ id: 'second', type: 'fault', code: 'busy' });
    expect(methods).not.toContain('account/read');
    await vi.advanceTimersByTimeAsync(6_000);
    await Promise.all([login, status]);
    expect(methods.filter(method => method === 'account/login/start')).toHaveLength(1);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'refresh', type: 'account', method: 'chatgpt' }));
  } finally { await host.close(); vi.useRealTimers(); }
});

it('does not confirm cancellation for a thread that has not been admitted', async () => {
  const home = process.cwd();
  const post = vi.fn();
  const host = createHost({ home, cwd: home, version: 'test', post, transport: () => replayTransport(home, 'test', fixture) });
  await host.handle({ id: 'stop', method: 'cancel', threadId: randomUUID() });
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ id: 'stop', type: 'fault', code: 'cancelUnconfirmed' }));
  await host.handle({ id: 'end', method: 'shutdown' });
});

it('passes a checked skill to a workflow turn only if explicitly requested by the role', async () => {
  const { stageThreadSkills } = await import('@flow/config');
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-role-host-'));
  const post = vi.fn();
  const host = createHost({ home, cwd: home, version: 'test', post, transport: () => replayTransport(home, 'test', fixture),
    workflowFixture: { turns: [{ input: 'Пример', answer: '{"report":"Без скилла"}',
      withSkill: { name: 'check', answer: '{"report":"Прочитан скилл"}' } }] } });
  try {
    for (const requested of [true, false]) {
      const slot = randomUUID();
      const staged = stageThreadSkills(home, slot, [[
        { path: 'skills/check', text: '', directory: true },
        { path: 'skills/check/SKILL.md', text: '---\nname: check\ndescription: Example\n---\nPrivate instructions.', directory: false }]]);
      const binding = { slot, seal: staged.seal, revision: '1'.repeat(64), name: 'analyst', model: 'fast',
        effort: 'medium', sandbox: 'read-only', computerUse: false, instructions: 'Use approved inputs.', common: 'Check facts.',
        servers: [], skills: [{ name: 'check', description: 'Example', revision: '2'.repeat(64), requested }] };
      const task = { threadId: slot, role: 'analyst', model: 'fast', input: 'Пример', prompt: 'Сверь итог.', binding };
      await host.handle({ method: 'graphAgent', id: slot, task });
      expect(post.mock.lastCall![0]).toMatchObject({ type: 'graphAgent',
        answer: { report: requested ? 'Прочитан скилл' : 'Без скилла', model: 'fast' } });
      await host.handle({ method: 'graphAgent', id: slot, task: { ...task, role: 'developer' } });
      expect(post.mock.lastCall![0]).toMatchObject({ type: 'fault' });
      await host.handle({ method: 'graphAgent', id: slot, task: { ...task, effort: 'high' } });
      expect(post.mock.lastCall![0]).toMatchObject({ type: 'fault' });
      expect(JSON.stringify(post.mock.calls)).not.toContain('Private instructions');
      staged.close();
    }
  } finally { await host.close(); await rm(home, { recursive: true, force: true }); }
});

it.runIf(process.platform === 'darwin')('opens a session in a branch in the branch\'s working copy, with its rights and nothing else', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'flow-host-')));
  const cwd = join(home, 'workspace/chat');
  const [branch, repository] = [randomUUID(), randomUUID()];
  const tree = join(home, 'workspace', 'worktrees', branch);
  const clone = join(home, 'workspace', 'repos', 'local-' + repository);
  for (const folder of [cwd, tree, tree + '-tmp', clone]) await mkdir(folder, { recursive: true });
  const post = vi.fn();
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const host = createHost({ home, cwd, version: 'test', post, user: home, transport: () => {
    const fake = replayTransport(home, 'test', fixture);
    return { ...fake, send(raw: object) { sent.push(raw as never); fake.send(raw); } };
  } });
  try {
    await host.handle({ id: 's', method: 'status' });
    const { session } = post.mock.lastCall![0];
    const code = { branch, repository, workspace: 'workspace', name: 'fix/one', closed: [] };
    await host.handle({ id: 'q', method: 'send', session, threadId: 't', text: 'Проверка связи', code });
    expect(post).toHaveBeenLastCalledWith({ id: 'q', type: 'answer', text: 'Связь с тестовым тредом установлена.' });
    const start = sent.find(item => item.method === 'thread/start')!;
    expect(start.params).toMatchObject({ cwd: tree, config: { default_permissions: expect.stringMatching(/^flow-code-[0-9a-f]{16}$/), 'features.shell_tool': true, 'features.memories': false } });
    const profile = (start.params.config as { default_permissions: string }).default_permissions;
    expect(String(start.params.developerInstructions)).toContain('"fix/one"');
    const rules = (start.params.config as { permissions: Record<string, { filesystem: Record<string, unknown> }> }).permissions[profile]!.filesystem;
    expect(rules[tree + '-tmp']).toBe('write');
    // A working copy Flow makes later is closed too: the thread is taken again with rules that name it.
    const later = join(home, 'workspace', 'worktrees', randomUUID());
    await mkdir(later);
    await host.handle({ id: 'q2', method: 'send', session, threadId: 't', text: 'Проверка связи', code });
    const starts = sent.filter(item => item.method === 'thread/start');
    expect(starts).toHaveLength(2);
    const next = starts[1]!.params.config as { default_permissions: string; permissions: Record<string, { filesystem: Record<string, unknown> }> };
    expect(next.default_permissions).not.toBe(profile);
    expect(next.permissions[next.default_permissions]!.filesystem[later]).toBe('deny');
    // With tools, for another purpose, or a branch without its working copy: refused.
    await host.handle({ id: 'tools', method: 'send', session, threadId: 'u', text: 'Проверка связи', code, tools: true });
    expect(post).toHaveBeenLastCalledWith({ id: 'tools', type: 'fault', code: 'unauthorized' });
    await host.handle({ id: 'gone', method: 'send', session, threadId: 'v', text: 'Проверка связи', code: { ...code, branch: randomUUID() } });
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'gone', type: 'fault' }));
  } finally {
    await host.close();
    await rm(home, { recursive: true, force: true });
  }
});
