import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRedactor } from '@flow/logging';
import { openStorage, type Storage } from '@flow/db';
import type { MemoryProposal, MemoryScope } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { processMemories } from './process-memory';

let db: Storage;
let home: string;
const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const scope = { kind: 'workflow', key: 'digest' } as const;
const text = 'Сроки идут в начале сообщения.';
const generation = 1;
const note = (text: string, area: MemoryScope = scope): MemoryProposal => ({ text, scope: area, by: 'user', category: 'lesson',
  source: { kind: 'chat', id: 'manual', internal: false, external: 'unknown' } });
const reason = 'Проверка.';
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-candidates-'));
  for (const dir of ['state', 'backups', 'memory/repos', 'memory/workflows', 'memory/agents'])
    mkdirSync(join(home, dir), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });
function fixture() {
  let user = owner;
  let session = randomUUID();
  const redactor = createRedactor();
  const logs = { query: vi.fn().mockResolvedValue([]) };
  const service = processMemories(home, db, { owner: () => user, sessionId: () => session }, redactor, logs, vi.fn());
  return { ...service, redactor, logs, reconnect() { session = randomUUID(); }, switchOwner() { user = other; } };
}
it('guards metadata, attribution, account changes and the immutable receipt timestamp on retry', async () => {
  const test = fixture();
  const flow = test.session();
  test.redactor.protect('demo-private');
  expect(() => flow.propose(note(text, { ...scope, key: 'demo-private' }), reason)).toThrow();
  expect(flow.cards()).toEqual([]);
  expect(readdirSync(join(home, 'memory/workflows'))).toEqual([]);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T01:00:00Z'));
  flow.propose(note(text), reason);
  const { id, digest, version } = flow.cards()[0]!;
  const choice = { id, digest, version, decision: 'approve' as const };
  clock.mockReturnValue(Date.parse('2026-01-02T01:00:00Z'));
  vi.spyOn(flow.index.inbox, 'finish').mockImplementationOnce(() => { throw new Error('Interrupted'); });
  expect(() => flow.decide(choice)).toThrow('Interrupted');
  clock.mockReturnValue(Date.parse('2026-01-03T01:00:00Z'));
  expect(flow.decide(choice)).toBe('accepted');
  expect(() => db.memory(other).inbox.approvedAt(id, version, digest)).toThrow();
  expect(flow.library.list()[0]?.entry.confirmedAt).toBe('2026-01-02T01:00:00.000Z');
  expect(readFileSync(join(home, 'memory/workflows/digest.md'), 'utf8').split(text)).toHaveLength(2);
  db.activity.refresh('UTC');
  const day = db.activity.day({ date: '2026-01-02', who: 'me' });
  expect(day.items.some(item => item.kind === 'approve')).toBe(true);
  expect(JSON.stringify(day)).not.toContain(id);
  test.switchOwner();
  expect(() => test.session()).toThrow();
  expect(() => flow.library.list()).toThrow();
});
it('checks stored step, chat and log content without trusting renderer claims', async () => {
  const test = fixture();
  const flow = test.session();
  const input = { source: 'sentry' as const, key: randomUUID(), project: 'billing', title: 'PAY-241', time: new Date().toISOString() };
  const { id: run } = db.runs.enqueue('sentry-fix', input).run;
  db.runs.claim(1, ['sentry-fix']);
  const step = db.runs.begin(run, 'develop');
  db.runs.complete(step.id, { summary: text });
  const fromStep = { kind: 'step' as const, run, step: step.id };
  await expect(flow.suggest({ generation, origin: fromStep, text: 'Подмена' })).rejects.toThrow();
  expect(await flow.suggest({ generation, origin: fromStep, text })).toBe('pending');
  const log = { kind: 'log' as const, run, seq: 4, session: randomUUID() };
  await expect(flow.suggest({ generation, origin: log, text })).rejects.toThrow();
  test.logs.query.mockResolvedValue([{ ...log, msg: 'Проверен заказ.' }]);
  await expect(flow.suggest({ generation, origin: log, text })).rejects.toThrow();
  expect(await flow.suggest({ generation, origin: log, text: 'Проверен заказ.' })).toBe('pending');
  const version = { revision: 1, digest: owner };
  for (const [account, message] of [[owner, 'Первое'], [owner, 'Второе'], [other, 'Чужое']] as const) {
    const { id } = db.chats.reserve(account, randomUUID(), randomUUID(), { kind: 'process', id: 'digest', version }, message);
    db.runs.enqueue('digest', { ...input, source: 'chat', key: id, project: 'billing-api' }, 0, version, { id });
    const request = { generation, origin: { kind: 'chat' as const, run: id }, text: message };
    await expect(flow.suggest({ ...request, text: 'Другая строка' })).rejects.toThrow();
    if (account === owner) expect(await flow.suggest(request)).toBe('pending');
    else await expect(flow.suggest(request)).rejects.toThrow();
  }
  expect(flow.cards().map(item => item.proposal.text).sort()).toEqual([text, 'Проверен заказ.', 'Первое', 'Второе'].sort());
});


it('says why a decision was not taken and keeps the card for the next try', () => {
  const flow = fixture().session();
  flow.propose(note(text), reason);
  const edit = (text: string) => { const { id, version, digest } = flow.cards()[0]!; return flow.decide({ id, version, digest, decision: 'edit', text }); };
  expect(['password: hunter2', 'x'.repeat(1201), ' \n '].map(edit)).toEqual(['secret', 'long', 'text']);
  expect(flow.cards()).toMatchObject([{ version: 1, status: 'pending', proposal: { text } }]);
  // What a file cannot hold is replaced, not refused.
  expect(edit('Срок < недели,\nпотом итог.')).toBe('pending');
  expect(flow.cards()).toMatchObject([{ version: 2, proposal: { text: 'Срок ‹ недели, потом итог.' } }]);
  const { id, version, digest } = flow.cards()[0]!, file = join(home, 'memory/workflows/digest.md');
  writeFileSync(file, '---\nscope: workflow\nworkflow: other\n---\n- Чужая.\n');
  expect(flow.decide({ id, version, digest, decision: 'approve' })).toBe('file');
  expect(flow.cards()).toMatchObject([{ version: 2, status: 'pending' }]);
  rmSync(file);
  expect(flow.decide({ id, version, digest, decision: 'approve' })).toBe('accepted');
});

it('does not adopt a changed pin as part of a recovered approval', async () => {
  const flow = fixture().session();
  flow.propose(note(text), reason);
  const { id, version, digest } = flow.cards()[0]!;
  const choice = { id, version, digest, decision: 'approve' as const };
  vi.spyOn(flow.index.inbox, 'finish').mockImplementationOnce(() => { throw new Error('Interrupted'); });
  expect(() => flow.decide(choice)).toThrow('Interrupted');
  const file = join(home, 'memory/workflows/digest.md');
  const modified = readFileSync(file, 'utf8').replace(' -->', ' pin:1 -->');
  writeFileSync(file, modified);
  expect(flow.decide(choice)).toBe('conflict');
  expect(readFileSync(file, 'utf8')).toBe(modified);
});


it('records only the notes actually supplied to a successful process thread', async () => {
  const test = fixture();
  const flow = test.session();
  const { id } = db.runs.enqueue('sentry-fix', { source: 'sentry', key: 'x', project: 'billing', title: 'PAY-241',
    time: new Date().toISOString() }).run;
  flow.propose(note(text, { kind: 'agent', key: 'developer' }), reason);
  const [card] = flow.cards();
  const seen: string[] = [];
  const work = async (notes?: { text: string }[]) => {
    seen.push(...(notes ?? []).map(item => item.text));
    return { threadId: randomUUID() };
  };
  await test.execute(id, 'developer', work);
  expect(seen).toEqual([]);
  flow.decide({ id: card!.id, version: card!.version, digest: card!.digest, decision: 'approve' });
  await test.execute(id, 'reviewer', work);
  await expect(test.execute(id, 'developer', async () => {
    test.reconnect();
    return { threadId: randomUUID() };
  })).rejects.toThrow('Memory access expired');
  await expect(test.execute(id, 'developer', async () => {
    for (const enabled of [false, true]) db.access.change({ kind: 'repo', enabled, epoch: db.access.epoch() },
      { id: 'billing-api', branch: 'main', remote: 'https://gitlab.invalid/billing/billing-api' });
    return { threadId: randomUUID() };
  })).rejects.toThrow('Memory access expired');
  await expect(test.execute(id, 'developer', async () => { throw new Error('No thread'); })).rejects.toThrow();
  expect(flow.index.used(id)).toEqual([]);
  await test.execute(id, 'developer', work);
  expect(seen).toEqual([text]);
  expect(flow.index.used(id)).toEqual(['m-' + card!.id]);
  test.switchOwner();
  await test.execute(id, 'developer', work);
  expect(seen).toEqual([text]);
});


it('recovers a forgotten note after a crash between replacement and indexing without retaining text in the audit', async () => {
  const service = fixture();
  const flow = service.session();
  flow.propose(note(text), reason);
  const card = flow.cards()[0]!;
  flow.decide({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
  const [{ entry, revision }] = flow.library.list() as [ReturnType<typeof flow.index.get>];
  vi.spyOn(flow.index, 'rebuild').mockImplementationOnce(() => { throw new Error('Index unavailable'); });
  expect(() => flow.change({ id: entry.id, revision })).toThrow('Index unavailable');
  const forget = () => readFileSync(join(home, 'memory/workflows/digest.md'), 'utf8');
  expect(forget()).not.toContain(text);
  db.close();
  db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations'), mode: 'replay' });
  const restored = fixture().session();
  expect(restored.library.list()).toEqual([]);
  const { default: Database } = await import('better-sqlite3');
  const check = new Database(join(home, 'state/runtime.db'), { readonly: true });
  try {
    const rows = check.prepare("SELECT * FROM audit_log WHERE action LIKE 'memory.forget%' ORDER BY id").all();
    expect(rows).toMatchObject([{ action: 'memory.forget.requested' }, { action: 'memory.forget' }]);
    expect(JSON.stringify(rows)).not.toContain(text);
    expect(check.prepare('SELECT * FROM memory_changes').all()).toEqual([]);
  } finally { check.close(); }
});


function diagnostic(test: ReturnType<typeof fixture>, extra = {}) {
  const flow = test.session();
  const { id } = db.runs.enqueue('engine-check', { source: 'manual', key: randomUUID(), project: 'demo',
    title: 'Произвольные данные не могут стать памятью.', time: new Date().toISOString(), ...extra }).run;
  const offer = flow.observeDiagnostic(id);
  db.runs.claim(1, ['engine-check']);
  const step = db.runs.begin(id, 'dispatch');
  db.runs.bind(id, '123', 'check');
  db.runs.complete(step.id);
  db.runs.finish(id, 'completed');
  return { id, offer, step };
}

it('never elevates existing candidates, manual suggestions or changed rules during a diagnostic', () => {
  const test = fixture();
  const flow = test.session();
  const { index } = flow;
  const { value, revision } = index.preferences();
  const first = diagnostic(test);
  index.configure({ ...value, automatic: ['workflow', 'repo', 'agent'] }, revision);
  expect(() => index.configure(value, revision)).toThrow();
  expect(first.offer()).toBe('pending');
  expect(() => flow.observeDiagnostic(first.id)).toThrow();
  const next = diagnostic(test);
  expect(next.offer()).toBe('duplicate');
  expect(flow.cards()).toHaveLength(1);
  const { proposal } = flow.cards()[0]!;
  expect(flow.propose({ ...proposal, text: 'Подмена происхождения.' }, 'Не от движка.')).toBe('pending');
  expect(flow.library.list()).toEqual([]);
});
it.each(['session', 'external', 'secret', 'onlyAgent', 'manual', 'allowed'])('checks actual provenance and configured scope for %s', scenario => {
  const test = fixture();
  const flow = test.session();
  const auto = scenario !== 'manual';
  if (auto) flow.index.configure({ ...flow.index.settings(), automatic: scenario === 'onlyAgent' ? ['agent'] : ['workflow'] });
  const { id, offer, step } = diagnostic(test, scenario === 'external' ? { source: 'sentry' } : {});
  if (scenario === 'secret') test.redactor.protect('проверка n8n');
  if (scenario === 'session') test.reconnect();
  if (scenario === 'secret') expect(offer).toThrow();
  else offer();
  if (scenario === 'allowed') {
    const { entry } = flow.library.list()[0]!;
    expect(entry).toMatchObject({ category: 'fact', confirmedBy: 'rule', by: 'engine', source: { external: 'no', id, step: step.id } });
    expect(entry.text).not.toContain('Произвольные');
    expect(flow.cards()).toEqual([]);
  } else {
    expect(flow.library.list()).toEqual([]);
    expect(flow.cards()).toHaveLength(['manual', 'onlyAgent'].includes(scenario) ? 1 : 0);
  }
});

it('checks the complete receipt for a rule on every read, including after a file or scope change', () => {
  const test = fixture();
  const flow = test.session();
  flow.index.configure({ ...flow.index.settings(), automatic: ['workflow'] });
  expect(diagnostic(test).offer()).toBe('accepted');
  const path = join(home, 'memory/workflows/engine-check.md');
  const first = readFileSync(path, 'utf8');
  const original = flow.library.list()[0]!.entry;
  expect(original.confirmedBy).toBe('rule');
  for (const text of [first.replace('проверка', 'подмена'), first.replace(original.source.id, randomUUID()),
    first.replace(original.id, 'm-' + randomUUID())]) {
    writeFileSync(path, text);
    expect(flow.library.list()[0]!.entry).toMatchObject({
      confirmedBy: 'file', source: { kind: 'file', external: 'unknown' },
    });
  }
  rmSync(path);
  writeFileSync(join(home, 'memory/agents/developer.md'), first.replace('scope: workflow', 'scope: agent')
    .replace('workflow: engine-check', 'agent: developer'));
  expect(flow.library.list()[0]!.entry.confirmedBy).toBe('file');
});

it('rebuilds search after runtime reset without treating missing usage data as inactivity', async () => {
  const first = fixture().session();
  first.propose(note(text), reason);
  const { id, version, digest } = first.cards()[0]!;
  first.decide({ id, version, digest, decision: 'approve' });
  const [item] = first.library.list();
  const ref = { id: item!.entry.id, revision: item!.revision };
  first.index.record([{ ...ref, thread: randomUUID(), run: randomUUID() }]);
  expect(first.index.get(ref.id).lastUsed).not.toBeNull();
  first.propose(note('Черновая заметка.'), reason);
  expect(first.cards()).toHaveLength(1);
  db.close();
  rmSync(join(home, 'state', 'runtime.db'));
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const next = fixture().session();
  expect(next.cards()).toEqual([]);
  const result = next.library.list('Сроки');
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ entry: { id: ref.id, text }, lastUsed: null, lastRun: null });
});
