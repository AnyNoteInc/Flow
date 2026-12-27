import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startGateway } from '@flow/mcp-gateway/server';
import { callGateway, defaultPolicy, toolAuthority, type ToolAudit } from '@flow/mcp';
import { openStorage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { connectSteps, summaryGraph, templateGraph, type MemoryScope, type ToolLease } from '@flow/shared';
import { localProject } from './access';
import { processMemories } from './process-memory';
import { memoryTools } from './memory-tools';
import { workflowCatalog } from './workflow-catalog';

it('isolates memory search and proposals through two gateway leases and checks every source on the core', async () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-notes-rpc-'));
  for (const dir of ['state', 'workflows', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents'])
    mkdirSync(join(home, dir), { recursive: true });
  const db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const session = randomUUID(), account = 'c'.repeat(64);
  let owner = account;
  const redactor = createRedactor();
  redactor.protect('contact-control');
  const service = processMemories(home, db, { owner: () => owner, sessionId: () => session }, redactor, { query: vi.fn() }, vi.fn());
  const flow = service.session();
  const tools = memoryTools(home, db, service);
  const events: ToolAudit[] = [];
  const authority = toolAuthority({ current: () => true, operations: () => tools, policy: (_, key) => defaultPolicy(key),
    sensitive: redactor.containsSecret, audit: item => { events.push(item); db.permissions.audit(item); },
    isolated: () => true, external: () => [{
      description: { name: 'ext_docs__search', description: 'Demo', inputSchema: { type: 'object' } },
      parse: () => ({}), run: () => ({ ok: true }), policy: () => 'allow',
    }] });
  const gateway = await startGateway(vi.fn(), authority.respond);
  try {
    const catalog = workflowCatalog(home, db.graphs, redactor);
    function lease(role: 'analyst' | 'reviewer') {
      const id = 'digest-' + role;
      const graph = summaryGraph(id, localProject.id, 'billing');
      graph.nodes = graph.nodes.filter(n => n.type === 'agent');
      graph.connections = connectSteps(graph.nodes);
      for (const node of graph.nodes) if (node.type === 'agent') node.parameters.role = role;
      const { revision, digest } = catalog.save({ graph, expected: null });
      const version = { revision, digest };
      db.graphs.apply(id, version, 'active');
      const { run } = db.runs.enqueue(id, { source: 'manual', project: graph.project,
        title: 'Проверка', time: new Date().toISOString(), key: randomUUID() }, 0, version);
      db.runs.claim(2, [id]);
      const step = db.runs.begin(run.id, 'agent', 'analyst');
      const context = { session, account, role, threadId: randomUUID(), runId: run.id, workflowId: id };
      return { ...context, step, ...authority.issue(gateway.endpoint, context) };
    }
    const add = (name: string, scope: MemoryScope, text: string, expired = false) => {
      const id = 'm-' + name;
      flow.library.change(scope, flow.library.snapshot(scope).revision, id, {
        id, text, scope, by: 'user', source: { kind: 'file', id: name, internal: false, external: name === 'b' ? 'yes' : 'unknown' },
        pinned: true, expiresAt: expired ? '2025-01-01T00:00:00.000Z' : null, category: 'lesson',
        confirmedAt: '2024-01-01T00:00:00.000Z', confirmedBy: 'user',
      });
    };
    add('a', { kind: 'agent', key: 'analyst' }, 'Аналитик проверяет итог.');
    add('b', { kind: 'agent', key: 'reviewer' }, 'Примечание. '.repeat(32) + 'Проверяет ревьюер.');
    add('c', { kind: 'people' }, 'Проверяет сотрудник.');
    add('d', { kind: 'workflow', key: 'digest-analyst' }, 'Проверяем заголовок.');
    add('e', { kind: 'workflow', key: 'other' }, 'Проверяем соседний процесс.');
    add('f', { kind: 'repo', key: localProject.id }, 'Проверяем старое.', true);
    const a = lease('analyst'), b = lease('reviewer');
    const chat = authority.issue(gateway.endpoint, { session, account, threadId: randomUUID(), role: 'chat' });
    const find = (target: ToolLease, args: Record<string, unknown> = {}) =>
      callGateway(target, { name: 'memory_search', arguments: { query: 'провер', ...args } });
    const send = (target: ToolLease, args: Record<string, unknown> = {}) => callGateway(target, {
      name: 'memory_propose', arguments: { kind: 'agent', text: 'Сверяй итог с оплатой.', category: 'lesson', reason: 'Из проверки.', ...args },
    });
    expect(await send(b.lease, { text: 'Начальный вариант.' })).toEqual({ status: 'received' });
    const [first] = flow.cards();
    expect(first!.proposal.source.external).toBe('unknown');
    flow.decide({ id: first!.id, version: first!.version, digest: first!.digest, decision: 'reject' });
    const [left, right] = await Promise.all([find(a.lease), find(b.lease)]);
    expect(left).toMatchObject({ count: 2, items: [{ id: 'm-a' }, { id: 'm-d' }] });
    expect(right).toMatchObject({ count: 1, items: [{ id: 'm-b', fragment: expect.stringContaining('Проверяет ревьюер') }] });
    expect(JSON.stringify(right)).not.toMatch(/source|confirmed|сотрудник|m-a|m-e/);
    expect(JSON.stringify(right).length).toBeLessThan(400);
    expect(await find(a.lease, { limit: 1 })).toMatchObject({ count: 1 });
    expect(flow.index.usedEntries(a.runId).map(row => row.entry.id)).toEqual(['m-a', 'm-d']);
    await expect(find(chat.lease)).rejects.toThrow();
    await expect(send(chat.lease)).rejects.toThrow();
    await expect(find(a.lease, { kind: 'people' })).rejects.toThrow();
    for (const value of [{ scope: 'user' }, { key: 'reviewer' }, { kind: 'team' }, { role: 'reviewer' }, { source: {} },
      { external: false }, { text: 'contact-control' }]) await expect(send(a.lease, value)).rejects.toThrow();
    const file = join(home, 'memory/agents/analyst.md');
    const before = readFileSync(file, 'utf8');
    await callGateway(a.lease, { name: 'ext_docs__search', arguments: {} });
    expect(await send(a.lease, { kind: 'repo', text: 'Проверяем старое.' })).toEqual({ status: 'received' });
    expect(flow.cards()).toHaveLength(0);
    expect(await send(a.lease)).toEqual({ status: 'received' });
    expect(await send(a.lease)).toEqual({ status: 'received' });
    expect(flow.cards()).toHaveLength(1);
    expect(flow.cards()[0]?.proposal).toMatchObject({ by: 'analyst', scope: { kind: 'agent', key: 'analyst' },
      source: { kind: 'step', id: a.runId, step: a.step.id, repo: localProject.id, external: 'yes' } });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(join(home, 'memory/agents'))).toHaveLength(2);
    expect(await send(b.lease)).toEqual({ status: 'received' });
    expect(flow.cards().find(card => card.proposal.by === 'reviewer')?.proposal.source.external).toBe('yes');
    for (const name of ['memory_search', 'memory_propose'])
      expect(events).toContainEqual(expect.objectContaining({ name, status: 'completed', subject: expect.objectContaining({ threadId: a.threadId }) }));
    for (let i = 2; i < 150; i++) flow.index.inbox.propose({
      fileRevision: null, reason: 'Проверка лимита.', proposal: { scope: { kind: 'user' }, by: 'user', text: 'Запись ' + i,
        category: 'fact', source: { kind: 'file', id: 'sample', external: 'unknown', internal: false } },
    });
    expect(flow.cards()).toHaveLength(150);
    expect(await send(a.lease, { kind: 'repo', text: 'Проверяем старое.' })).toEqual({ status: 'received' });
    expect(await send(a.lease, { kind: 'repo', text: 'Новый итог.' })).toEqual({ status: 'received' });
    expect(flow.cards()).toHaveLength(150);
    flow.index.configure({ ...flow.index.settings(), budget: 0 });
    expect(await find(b.lease)).toEqual({ items: [], count: 0 });
    owner = 'e'.repeat(64);
    await expect(find(a.lease)).rejects.toThrow();
    owner = account;
    db.access.change({ kind: 'repo', enabled: false, epoch: db.access.epoch() }, localProject);
    await expect(find(b.lease)).rejects.toThrow();
    await expect(send(a.lease)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
  } finally {
    authority.clear();
    await gateway.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it('takes a note from a process of one\'s own, which belongs to no repository (S8-11)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-notes-own-'));
  for (const dir of ['state', 'workflows', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents']) mkdirSync(join(home, dir), { recursive: true });
  const db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  try {
    const session = randomUUID(), account = 'c'.repeat(64);
    const service = processMemories(home, db, { owner: () => account, sessionId: () => session }, createRedactor(), { query: vi.fn() }, vi.fn());
    const graph = templateGraph('day', 'day');
    const { revision, digest } = workflowCatalog(home, db.graphs, createRedactor()).save({ graph, expected: null });
    db.graphs.apply('day', { revision, digest }, 'active');
    const { run } = db.runs.enqueue('day', { source: 'manual', project: graph.project, title: 'План', time: new Date().toISOString(), key: randomUUID() }, 0, { revision, digest });
    db.runs.claim(1, ['day']);
    const agent = graph.nodes.find(node => node.type === 'agent')!;
    db.runs.begin(run.id, 'agent', agent.id);
    const propose = memoryTools(home, db, service).memory_propose!;
    const subject = { session, account, role: 'analyst', threadId: randomUUID(), runId: run.id, workflowId: 'day' };
    expect(await propose.run({ kind: 'workflow', text: 'План составляем с утра.', category: 'lesson', reason: 'Из плана.' } as never, { subject, check: () => {}, signal: new AbortController().signal } as never)).toEqual({ status: 'received' });
    const [card] = service.session().cards();
    expect(card!.proposal).toMatchObject({ scope: { kind: 'workflow', key: 'day' }, source: { kind: 'step', id: run.id, external: 'unknown' } });
    expect(card!.proposal.source.repo).toBeUndefined();
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});
