import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { createScreenLock } from '@flow/screen';
import { copyGraph, dailyMailGraph, defaultPresets, type GraphNode, type ComputerUseStatus } from '@flow/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dailyMail, mailWindow, type MailReader } from './daily-mail';
import type { ExchangeMail } from './exchange-mail';
import { processMemories } from './process-memory';
import { mailboxOwner, publicationService, revisionOf } from './publication';
import { scheduleRunner } from './schedules';
import { dailyMailFixture } from './substitute';
import { testedProfiles } from './summary';
import { workflowCatalog } from './workflow-catalog';

const graph = dailyMailGraph();
const node = graph.nodes[0]!;
const due = Date.parse('2026-12-20T06:00:00Z');
const now = Date.parse('2026-12-21T07:15:39Z');
const letter = { date: '2026-12-20 13:15', sender: 'Вера Летова', subject: 'Сверка PAY-123', summary: 'До пятницы проверить расчёты.' };
const ready: ComputerUseStatus = { simulated: false, reason: 'ready', version: '26.1' };
let home: string;
let db: Storage;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'flow-daily-mail-run-'));
  for (const dir of ['state', 'backups', 'workflows', 'memory/repos', 'memory/workflows', 'memory/agents'])
    mkdirSync(join(home, dir), { recursive: true });
  // Only the grant check needs live mode. No app-server, mail client, or external connector is started.
  db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function fixture(scheduled = true, exchange?: ExchangeMail, graph = dailyMailGraph(exchange ? 'okno' : 'apple'), time = () => now) {
  const account = { owner: vi.fn(() => 'a'.repeat(64)), sessionId: vi.fn(() => 'session-1') };
  const redactor = createRedactor();
  const catalog = workflowCatalog(home, db.graphs, redactor);
  const id = graph.id;
  const version = revisionOf(catalog.save({ graph, expected: null }));
  const presets = { ...defaultPresets, analyst: { ...defaultPresets.analyst, model: 'test-approved' } };
  db.setSettings('codex', { presets });
  db.graphs.recordTest({ id, version, testId: randomUUID(), ok: true, sent: 0, events: 1, channel: 'mail',
    finishedAt: new Date().toISOString(), executionId: '1', steps: graph.nodes.map(step => step.id), summary: 'Учебная сводка',
    fixture: dailyMailFixture, profiles: testedProfiles(graph, presets) });
  const service = publicationService(catalog, {
    checked: () => db.graphs.tested(id, version), validate: () => ({ ok: true, fixture: dailyMailFixture }), profiles: graph => testedProfiles(graph, presets),
  }, db, vi.fn(), undefined, account.owner, exchange?.fingerprint);
  const request = db.publications.get(service.request({ id, version, action: 'publish' }).id);
  function activate() {
    const card = service.decide({ id: request.id, version: request.version, digest: request.digest, decision: 'approve' });
    expect(card.status).toBe('approved');
    catalog.files.write(graph, false, null);
    db.graphs.apply(id, version, 'active');
    db.publications.checkpoint(card.id, 'applied');
    db.schedules.sync(card, due);
  }
  const { run } = db.runs.enqueue(id, { source: 'schedule', project: graph.project, title: graph.name,
    key: scheduled ? 'schedule.' + request.id + '.' + due : 'unrelated', time: new Date(due).toISOString() }, 0, version);
  const memories = processMemories(home, db, account, redactor, { query: vi.fn() }, vi.fn());
  const warn = vi.fn();
  const status = vi.fn(async () => ready);
  const answer = { threadId: randomUUID(), complete: false, items: [letter] };
  const read = vi.fn<MailReader>().mockResolvedValue(answer);
  const withScreen = createScreenLock();
  const mail = dailyMail({ db, catalog, account, memories, withScreen, status, read, warn, exchange, now: time });
  return { id, request, service, activate, run, account, status, read, warn, mail, withScreen, answer, memories, version, signal: new AbortController().signal };
}

it('uses the missed slot after sleep, but never expands a manual request or accepts a future slot', () => {
  const { run } = fixture();
  const until = '2026-12-21T07:15:00.000Z';
  expect(mailWindow(run, now)).toEqual({ since: '2026-12-19T06:00:00.000Z', until });
  expect(mailWindow({ ...run, event: { ...run.event, source: 'manual' } }, now)).toEqual({ since: '2026-12-20T07:15:00.000Z', until });
  expect(() => mailWindow(run, due - 1)).toThrow('Invalid mail deadline');
});

it('requires an active publication, original owner, matching version and an enabled schedule for scheduled events', () => {
  const { activate, mail, run, account, version, read } = fixture();
  expect(() => mail.forRun(run)).toThrow('Mail publication required');
  activate();
  expect(mail.permitted(run)).toBe(true);
  expect(mail.permitted({ ...run, version: { ...version, revision: version.revision + 1 } })).toBe(false);
  expect(mail.permitted({ ...run, event: { ...run.event, source: 'sentry' } })).toBe(false);
  expect(mail.permitted({ ...run, event: { ...run.event, key: 'schedule.forged' } })).toBe(false);
  account.owner.mockReturnValueOnce('b'.repeat(64));
  expect(mail.permitted(run)).toBe(false);
  const { workflowId, activation, control } = db.schedules.get(graph.id)!;
  db.schedules.control({ workflowId, activation, control, enabled: false }, null);
  expect(mail.permitted(run)).toBe(false);
  const manual = { ...run, event: { ...run.event, source: 'manual' as const } };
  expect(mail.permitted(manual)).toBe(true);
  db.graphs.apply(graph.id, version, 'inactive');
  expect(mail.permitted(manual)).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

function scheduledFixture(alreadyDelivered = false) {
  const context = fixture(alreadyDelivered);
  const { activate, mail } = context;
  activate();
  const receipt = db.publications.latest(graph.id)!.card;
  const enqueue = vi.fn<Parameters<typeof scheduleRunner>[0]['deploy']['enqueue']>((id, version, event, priority, origin) =>
    db.runs.enqueue(id, event!, priority, version, origin));
  const clock = scheduleRunner({ db, changed: vi.fn(), failed: vi.fn(), now: () => now, mailReady: mail.scheduleReady,
    deploy: { state: () => mail.ready(receipt) ? 'ready' : 'blocked', blocked: () => undefined, enqueue } });
  return { ...context, clock, enqueue };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

it('retains the overdue slot until the approving ChatGPT session is ready', async () => {
  const { clock, account, enqueue, status } = scheduledFixture();
  try {
    account.sessionId.mockReturnValue('');
    clock.connect();
    expect(db.schedules.get(graph.id)?.nextAt).toBe(due);
    account.sessionId.mockReturnValue('session-2');
    account.owner.mockReturnValue('b'.repeat(64));
    clock.tick();
    expect(enqueue).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(db.schedules.get(graph.id)?.nextAt).toBe(due);
    account.owner.mockReturnValue('a'.repeat(64));
    clock.tick();
    clock.tick();
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(db.schedules.get(graph.id)!.nextAt).toBeGreaterThan(now);
  } finally { clock.close(); }
});

it('waits for Computer Use without consuming a deadline and delivers the original event once', async () => {
  const { clock, enqueue, status, read } = scheduledFixture();
  status.mockResolvedValueOnce({ ...ready, reason: 'app' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...ready, reason: 'failed' })
    .mockResolvedValueOnce({ ...ready, reason: 'off' });
  try {
    clock.connect();
    for (let i = 1; i <= 4; i++) {
      clock.tick();
      await settle();
      expect(status).toHaveBeenCalledTimes(i);
      expect(enqueue).not.toHaveBeenCalled();
      expect(db.schedules.get(graph.id)?.nextAt).toBe(due);
      clock.tick();
    }
    await settle();
    clock.tick();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![2]).toMatchObject({ source: 'schedule', time: new Date(due).toISOString() });
    expect(db.schedules.get(graph.id)!.nextAt).toBeGreaterThan(now);
    expect(read).not.toHaveBeenCalled();
  } finally { clock.close(); }
});

it.each(['pause', 'session', 'owner', 'sleep', 'disconnect', 'close'])('ignores a late Computer Use check after %s', async change => {
  const { clock, enqueue, status, account, read } = scheduledFixture();
  let finish!: (state: ComputerUseStatus) => void;
  status.mockReturnValueOnce(new Promise<ComputerUseStatus>(resolve => { finish = resolve; }));
  try {
    clock.connect();
    expect(status).toHaveBeenCalledOnce();
    const { activation, control } = db.schedules.get(graph.id)!;
    if (change === 'pause') clock.control({ workflowId: graph.id, activation, control, enabled: false });
    if (change === 'session') account.sessionId.mockReturnValue('session-2');
    if (change === 'owner') account.owner.mockReturnValue('b'.repeat(64));
    if (change === 'sleep') clock.suspend();
    if (change === 'disconnect') clock.disconnect();
    if (change === 'close') clock.close();
    finish(ready);
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(db.schedules.get(graph.id)?.nextAt).toBe(change === 'pause' ? null : due);
  } finally { clock.close(); }
});

it('advances an already delivered deadline without probing or reading again', () => {
  const { clock, enqueue, status, read } = scheduledFixture(true);
  try {
    clock.connect();
    expect(db.schedules.get(graph.id)!.nextAt).toBeGreaterThan(now);
    expect(status).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  } finally { clock.close(); }
});

it('rechecks the session after acquiring the shared screen lock', async () => {
  const { activate, mail, run, account, status, read, withScreen, signal } = fixture();
  activate();
  const step = mail.forRun(run);
  const busy = withScreen(signal, async () => { account.sessionId.mockReturnValue('session-2'); });
  const result = step.apply(node, signal);
  await busy;
  await expect(result).rejects.toThrow('Mail access revoked');
  expect(status).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('rechecks application permissions after awaiting Computer Use status', async () => {
  const { activate, mail, run, status, signal, read } = fixture();
  activate();
  status.mockImplementationOnce(async () => {
    db.access.change({ kind: 'application', epoch: db.access.epoch(), enabled: false },
      { id: 'example', branch: 'main', remote: 'https://example.invalid' });
    return ready;
  });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Mail access revoked');
  expect(read).not.toHaveBeenCalled();
});

it('discards the returned summary if access was withdrawn while reading', async () => {
  const { activate, mail, run, read, memories, signal, answer, version } = fixture();
  activate();
  read.mockImplementationOnce(async (_task, _signal, authorized) => {
    expect(authorized()).toBe(true);
    db.graphs.apply(graph.id, version, 'inactive');
    expect(authorized()).toBe(false);
    return answer;
  });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Mail access revoked');
  expect(memories.session().cards()).toEqual([]);
});

it.each<Partial<ComputerUseStatus>>([
  { reason: 'app' }, { reason: 'failed' }, { reason: 'off' }, { reason: 'unsupported' }, { simulated: true },
])('does not request a mailbox when Computer Use is unavailable or simulated (%j)', async state => {
  const { activate, mail, run, read, status, warn, signal } = fixture();
  activate();
  status.mockResolvedValueOnce({ ...ready, ...state });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Mail unavailable');
  expect(warn).toHaveBeenCalledWith(run.id, expect.stringContaining(state.reason === 'off' ? 'Права и безопасность' : 'Расширения → Codex'));
  expect(read).not.toHaveBeenCalled();
});

it('blocks execution if the selected model differs from the publication', async () => {
  const { service, activate, mail, run, read, signal, version } = fixture();
  activate();
  const step = mail.forRun(run);
  db.setSettings('codex', { presets: defaultPresets });
  expect(mail.permitted(run)).toBe(false);
  await expect(step.apply(node, signal)).rejects.toThrow('Mail access revoked');
  expect(read).not.toHaveBeenCalled();
  const id = graph.id;
  const previous = db.graphs.tested(id, version)!;
  db.graphs.recordTest({ ...previous, testId: randomUUID(), profiles: testedProfiles(graph, defaultPresets) });
  expect(service.request({ id, version, action: 'publish' }).id).toBeTruthy();
});

it('does not present an unreadable mailbox as an empty inbox', async () => {
  const { activate, mail, run, read, signal, answer, warn, memories } = fixture();
  activate();
  read.mockResolvedValueOnce({ ...answer, items: [] });
  const step = mail.forRun(run);
  await expect(step.apply(node, signal)).rejects.toThrow('Mail not read');
  expect(warn).toHaveBeenCalledWith(run.id, expect.stringContaining('В Apple Mail выберите «Входящие» в разделе Exchange'));
  expect(() => step.result()).toThrow('Missing mail result');
  expect(memories.session().cards()).toEqual([]);
});

it('uses the approved model and keeps mail contents in a pending memory card only', async () => {
  const { activate, mail, run, read, warn, signal, answer, memories } = fixture();
  activate();
  const step = mail.forRun(run);
  expect(() => step.result()).toThrow('Missing mail result');
  const report = await step.apply(node, signal);
  expect(read.mock.calls[0]![0]).toMatchObject({ runId: run.id, model: 'test-approved', ...mailWindow(run, now) });
  expect(report).toEqual({ threadId: answer.threadId, model: 'test-approved',
    summary: 'Обработана часть писем. Прочитанных писем за период — 1. Новых сводок во «Входящих» — 1.' });
  expect(warn).not.toHaveBeenCalled();
  expect(step.result()).toEqual({ sent: 0 });
  expect(memories.session().cards()).toMatchObject([{ status: 'pending', proposal: {
    source: { kind: 'run', id: run.id }, text: expect.stringContaining(letter.summary),
  } }]);
  await expect(step.apply(node, signal)).rejects.toThrow('Unexpected mail step');
  expect(read).toHaveBeenCalledTimes(1);
});

function connector() {
  const { date, sender, subject } = letter;
  const items = [{ date, sender, subject, preview: 'Нужна сверка отчёта до пятницы.' }];
  return { fingerprint: vi.fn(() => 'b'.repeat(64)),
    search: vi.fn<ExchangeMail['search']>().mockResolvedValue({ items, complete: true, unreadable: false }), items };
}

it.each([0, 95])('runs the approved Exchange step once at 09:00 Moscow or after %i minutes asleep', async delay => {
  const c = connector(), exchange = dailyMailGraph('okno');
  vi.useFakeTimers({ now: due - 1000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const { mail, activate, read, memories, status, signal } = fixture(false, c, exchange, Date.now);
    activate();
    const receipt = db.publications.latest(exchange.id)!.card;
    const jobs: Promise<unknown>[] = [];
    const enqueue = vi.fn<Parameters<typeof scheduleRunner>[0]['deploy']['enqueue']>((id, version, event, priority, origin) => {
      const created = db.runs.enqueue(id, event!, priority, version, origin);
      jobs.push(mail.forRun(created.run).apply(exchange.nodes[0]!, signal));
      return created;
    });
    const clock = scheduleRunner({ db, changed: vi.fn(), failed: vi.fn(), mailReady: mail.scheduleReady,
      deploy: { state: () => mail.ready(receipt) ? 'ready' : 'blocked', blocked: () => undefined, enqueue } });
    clock.connect();
    await vi.advanceTimersByTimeAsync(999);
    expect(enqueue).not.toHaveBeenCalled();
    if (delay) clock.suspend();
    await vi.advanceTimersByTimeAsync(1 + delay * 60_000);
    if (delay) {
      expect(enqueue).not.toHaveBeenCalled();
      clock.resume();
      await settle();
    }
    await Promise.all(jobs);
    expect(enqueue.mock.calls[0]?.[2]).toMatchObject({ source: 'schedule', time: new Date(due).toISOString() });
    expect(c.search.mock.calls[0]?.[0]).toMatchObject({ since: new Date(due - 86_400_000).toISOString(),
      until: new Date(due + delay * 60_000).toISOString() });
    expect(read).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
    expect(memories.session().cards()).toMatchObject([{ status: 'pending' }]);
    clock.disconnect();
    clock.connect();
    const plan = db.schedules.get(exchange.id)!;
    expect(plan.nextAt).toBe(due + 86_400_000);
    clock.control({ workflowId: exchange.id, activation: plan.activation, control: plan.control, enabled: false });
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    clock.close();
  } finally { vi.useRealTimers(); }
});

it('searches Exchange only after reviewing a separate grant, even with no permission for Computer Use', async () => {
  db.access.change({ kind: 'application', epoch: db.access.epoch(), enabled: false },
    { id: 'example', branch: 'main', remote: 'https://example.invalid' });
  const c = connector();
  const { activate, mail, run, status, read, signal, memories } = fixture(true, c);
  expect(mail.permitted(run)).toBe(false);
  activate();
  const card = db.publications.latest(graph.id)!.card;
  expect(card.content.connections).toEqual(['okno']);
  expect(card.content.changes.join(' ')).toMatch(/search_mail.*предыдущие шесть дней.*до 50 писем/);
  expect(await mail.scheduleReady('daily-mail')).toBe(true);
  expect(c.search).not.toHaveBeenCalled();
  const result = await mail.forRun(run).apply(dailyMailGraph('okno').nodes[0]!, signal);
  expect(result.summary).toBe('Новых прочитанных писем — 1. Новых сводок во «Входящих» — 1.');
  expect(JSON.stringify(result)).not.toContain(letter.subject);
  expect(c.search).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]![0]).toMatchObject({ exchange: c.items, ...mailWindow(run, now) });
  expect(status).not.toHaveBeenCalled();
  expect(memories.session().cards()).toMatchObject([{ status: 'pending', reason: expect.stringContaining('okno') }]);
});

it('does not silently switch a published Apple Mail workflow to Exchange', async () => {
  const c = connector();
  const { activate, mail, run, status, signal } = fixture(true, c, dailyMailGraph());
  activate();
  status.mockResolvedValue({ ...ready, reason: 'app' });
  expect(await mail.scheduleReady('daily-mail')).toBe(false);
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Mail unavailable');
  expect(c.search).not.toHaveBeenCalled();
});

it('invalidates an Exchange publication on source changes and checks again after the search', async () => {
  const c = connector();
  const { activate, mail, run, read, signal } = fixture(true, c);
  activate();
  c.search.mockImplementationOnce(async (_window, _signal, authorized) => {
    expect(authorized()).toBe(true);
    c.fingerprint.mockReturnValue('c'.repeat(64));
    expect(authorized()).toBe(false);
    return { items: c.items, complete: true, unreadable: false };
  });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Mail access revoked');
  expect(await mail.scheduleReady('daily-mail')).toBe(false);
  expect(mail.permitted(run)).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it.each(['empty', 'partial', 'error', 'changed'] as const)('handles Exchange %s without creating a memory entry', async mode => {
  const c = connector();
  const { activate, mail, run, read, signal, memories, answer } = fixture(true, c);
  activate();
  if (mode === 'error') c.search.mockRejectedValueOnce(new Error('private'));
  else if (mode === 'changed') read.mockResolvedValueOnce({ ...answer, items: [{ ...letter, sender: 'Другой' }] });
  else c.search.mockResolvedValueOnce({ items: [], complete: mode === 'empty', unreadable: mode === 'partial' });
  const result = mail.forRun(run).apply(node, signal);
  if (mode === 'empty') await expect(result).resolves.toMatchObject({ summary: expect.stringContaining('писем — 0') });
  else await expect(result).rejects.toThrow(/Exchange/);
  if (mode !== 'changed') expect(read).not.toHaveBeenCalled();
  expect(memories.session().cards()).toEqual([]);
});

function pair() {
  const c = connector();
  const other = { date: '2026-12-19 18:00', sender: 'Ирина Белова', subject: 'Релиз PAY-456', preview: 'Согласовать дату выпуска.' };
  const items = [...c.items, other];
  c.search.mockResolvedValue({ items, complete: true, unreadable: false });
  return { c, other, late: { date: other.date, sender: other.sender, subject: other.subject, summary: 'Согласовать дату.' } };
}

it('keeps the other summaries when one is missing and offers only its letter again', async () => {
  const { c, other, late } = pair();
  const { activate, mail, run, signal, memories } = fixture(true, c);
  activate();
  const result = await mail.forRun(run).apply(node, signal);
  expect(result.summary).toBe('Обработана часть писем. Новых прочитанных писем — 1. Новых сводок во «Входящих» — 1.');
  const [card] = memories.session().cards();
  expect(card?.proposal.text).toContain(letter.summary);
  memories.session().decide({ id: card!.id, version: card!.version, digest: card!.digest, decision: 'reject' });
  await mail.forRun(run).apply(node, signal);
  const isKnown = c.search.mock.calls[1]![3]!;
  expect([isKnown(c.items[0]!), isKnown(other), isKnown(late)]).toEqual([true, false, false]);
});

it.each(['order', 'repeat'])('rejects summaries which do not match the batch (%s)', async change => {
  const { c, late } = pair();
  const { activate, mail, run, read, signal, answer, memories } = fixture(true, c);
  activate();
  read.mockResolvedValueOnce({ ...answer, items: change === 'order' ? [late, letter] : [letter, letter] });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Unexpected Exchange result');
  expect(memories.session().cards()).toEqual([]);
});

it('reports a day without new letters even if an unsafe one is still in the interval', async () => {
  const c = connector();
  const { activate, mail, run, read, signal, warn } = fixture(true, c);
  activate();
  c.search.mockResolvedValueOnce({ items: [], complete: false, unreadable: false });
  await expect(mail.forRun(run).apply(node, signal)).resolves.toMatchObject({
    summary: 'Обработана часть писем. Новых прочитанных писем — 0. Новых сводок во «Входящих» — 0.' });
  expect(read).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it('saves the other notes when one is refused and fails when none is saved', async () => {
  const { c, late } = pair();
  const { activate, mail, run, read, signal, answer, memories, warn } = fixture(true, c);
  activate();
  const { inbox } = memories.session().index;
  const propose = inbox.propose;
  vi.spyOn(inbox, 'propose').mockImplementation((raw, identity) => {
    if (raw.proposal.text.includes(letter.subject)) throw new Error('refused');
    return propose(raw, identity);
  });
  read.mockResolvedValueOnce({ ...answer, items: [letter, late] });
  const result = await mail.forRun(run).apply(node, signal);
  expect(result.summary).toBe('Обработана часть писем. Новых прочитанных писем — 2. Новых сводок во «Входящих» — 1.');
  expect(warn).toHaveBeenCalledWith(run.id, expect.stringContaining('Не все сводки'));
  expect(memories.session().cards()).toHaveLength(1);
  read.mockResolvedValueOnce({ ...answer, items: [letter] });
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('refused');
  expect(warn).toHaveBeenCalledTimes(2);
});

it.each([true, false])('explains a full inbox before reading any mail (Exchange %s)', async exchange => {
  const c = connector();
  const { activate, mail, run, read, signal, memories, warn } = fixture(true, exchange ? c : undefined);
  activate();
  vi.spyOn(memories.session().index.inbox, 'hasCapacity').mockReturnValue(false);
  await expect(mail.forRun(run).apply(node, signal)).rejects.toThrow('Memory inbox full');
  expect(warn).toHaveBeenCalledWith(run.id, expect.stringContaining('неразобранных предложений'));
  expect(c.search).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

// S8-11: the block «Письма» in an ordinary process.
const copied = (source: 'apple' | 'okno', since: 'run' | 'day' = 'run') => {
  const graph = copyGraph(dailyMailGraph(source), 'mail-copy', 'Моя сводка');
  const [first, ...rest] = graph.nodes;
  return { ...graph, nodes: [{ ...first, parameters: { source, since } } as GraphNode, ...rest] };
};
type LettersNode = Extract<GraphNode, { type: 'letters' }>;

it('names the mailbox on the card of a process with letters and binds the approval to its owner and source', () => {
  const { request, activate, mail, run, account } = fixture(true, undefined, copied('apple'));
  expect(request.content).toMatchObject({ mailbox: 'apple', connections: [], channels: [], commGrant: expect.any(String) });
  expect(request.content.changes.join(' ')).toMatch(/Apple Mail.*с прошлого прогона.*не старше недели.*нет инструментов, серверов MCP, браузера и памяти.*отдельное решение/);
  expect(request.content.commGrant).not.toBe(mailboxOwner('daily-mail', account.owner()));
  expect(mail.permitted(run)).toBe(false);
  activate();
  expect(mail.permitted(run)).toBe(true);
  expect(mail.permitted({ ...run, event: { ...run.event, source: 'chat' } })).toBe(false);
  expect(mail.permitted({ ...run, event: { ...run.event, project: 'other' } })).toBe(false);
  db.setSettings('codex', { presets: defaultPresets }); // another model than the one checked
  expect(mail.permitted(run)).toBe(false);
});

it('gives the letters to the owner only, counts them for the history, and stops with the approval', async () => {
  const graph = copied('apple', 'day'), { activate, mail, run, read, signal, account } = fixture(true, undefined, graph);
  expect(() => mail.letters(run)).toThrow('Mail publication required');
  activate();
  const letters = mail.letters(run);
  expect(letters.owner).toBe(account.owner());
  const answer = await letters.read(graph.nodes[0] as LettersNode, signal);
  expect(answer).toMatchObject({ model: 'test-approved', summary: 'Обработана часть писем. Прочитанных писем — 1.',
    text: '2026-12-20 13:15 МСК · Вера Летова · Сверка PAY-123 — До пятницы проверить расчёты.' });
  expect(read.mock.calls[0]![0]).toMatchObject(mailWindow(run, now));
  account.sessionId.mockReturnValue('session-2');
  expect(() => letters.check(signal)).toThrow('Mail access revoked');
  await expect(letters.read(graph.nodes[0] as LettersNode, signal)).rejects.toThrow('Mail access revoked');
  expect(read).toHaveBeenCalledTimes(1);
});

it('reaches back to the last completed run, at least a day and at most a week, and leaves out letters already given', async () => {
  const c = connector(), graph = copied('okno'), { activate, mail, run, read, signal, account, version } = fixture(true, c, graph);
  activate();
  const node = graph.nodes[0] as LettersNode;
  await mail.letters(run).read(node, signal);
  expect(c.search.mock.calls[0]).toMatchObject([mailWindow(run, now), signal, expect.anything(), expect.anything(), 0]);
  // The last completed run gave this letter.
  const previous = db.runs.enqueue(graph.id, { ...run.event, source: 'manual', key: 'previous' }, 5, version).run;
  db.runs.claim(1, [graph.id]);
  db.runs.complete(db.runs.begin(previous.id, 'collect', node.id).id, { output: '2026-12-20 13:15 МСК · Вера Летова · Сверка PAY-123 — Прежняя сводка.', owner: account.owner() });
  db.runs.finish(previous.id, 'completed');
  vi.spyOn(db.runs, 'outputs').mockImplementation(() => [{ time: now - 3 * 86_400_000, output: '2026-12-20 13:15 МСК · Вера Летова · Сверка PAY-123 — Прежняя сводка.' }]);
  read.mockResolvedValueOnce({ threadId: randomUUID(), complete: true, items: [letter] });
  expect(await mail.letters(run).read(node, signal)).toMatchObject({ text: 'Новых прочитанных писем за период нет.', summary: 'Прочитанных писем — 0.' });
  const [window, , , known, lookback] = c.search.mock.calls[1]!;
  expect(window).toMatchObject({ since: '2026-12-18T07:15:00.000Z' });
  expect(known!(letter)).toBe(true);
  expect(known!({ ...letter, subject: 'Другая тема' })).toBe(false);
  expect(Math.round(lookback! / 86_400_000)).toBe(4);
  expect(mailWindow(run, now, now - 30 * 86_400_000).since).toBe('2026-12-14T07:15:00.000Z');
  expect(mailWindow(run, now, now - 60_000).since).toBe(mailWindow(run, now).since);
});

it('reads one mailbox at a time', async () => {
  const c = connector(), graph = copied('okno', 'day'), { activate, mail, run, read, signal, answer } = fixture(true, c, graph);
  activate();
  let release!: () => void;
  read.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ ...answer, items: [] }); }));
  const letters = mail.letters(run), node = graph.nodes[0] as LettersNode;
  const first = letters.read(node, signal), second = letters.read(node, signal);
  await settle();
  expect(read).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, second]);
  expect(read).toHaveBeenCalledTimes(2);
});
