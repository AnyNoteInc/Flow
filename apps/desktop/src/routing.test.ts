import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { createSentryPoller, normalizeIssue } from '@flow/integrations';
import { paymentRuleFor, routedEvent, summaryGraph, type RouteRule, type RoutedEvent, type SentryIssue } from '@flow/shared';
import { commandReview } from './command-review';
import { workflowCatalog } from './workflow-catalog';
import { eventRouting, paymentRule } from './routing';

const issue: SentryIssue = {
  id: '241', shortId: 'PAY-241', project: { slug: 'billing' }, level: 'error', status: 'unresolved',
  title: 'Двойная оплата', firstSeen: '2026-01-01T23:59:00Z', lastSeen: '2026-01-01T23:59:00Z',
};
const event = normalizeIssue(issue);
let db: Storage;
let root: string;
let available = true;
const observed = vi.fn<(id: string, event: RoutedEvent) => void>();
let commands: ReturnType<typeof commandReview>;
let router: ReturnType<typeof eventRouting>;
async function boot() {
  db = await openStorage(root, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const redactor = createRedactor();
  const catalog = workflowCatalog(root, db.graphs, redactor);
  if (!db.graphs.applied('second')) {
    const graph = summaryGraph('second', 'billing', 'billing');
    graph.trigger = { kind: 'event', source: 'sentry', event: 'issue.created' };
    const { digest, revision } = catalog.save({ graph, expected: null });
    db.graphs.apply(graph.id, { digest, revision }, 'active');
    catalog.files.write(graph, false, null);
  }
  commands = commandReview(db, catalog, vi.fn(), vi.fn());
  router = eventRouting({ db, live: false, commands, catalog, redactor, queue: { enqueue: db.runs.enqueue },
    deploy: { state: () => 'ready', enqueue: (workflow, version, input, priority, origin) =>
      db.runs.enqueue(workflow, input!, priority, version, origin) },
    notify: vi.fn(), observe: observed, builtinReady: () => available });
}
beforeEach(async () => {
  available = true;
  observed.mockReset();
  root = mkdtempSync(join(tmpdir(), 'flow-routing-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(root, folder));
  await boot();
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

it('keeps the sample project and Sentry host at the adapter boundary, including queued deliveries', () => {
  const rule = paymentRuleFor('second-team');
  expect(rule.project).toBe('second-team');
  for (const enabled of [true, false]) expect(() => router.save({ ...rule, enabled })).toThrow('Unavailable route');
  const external = routedEvent.parse({ ...event, issue: { ...event.issue, link: 'https://issues.example.org/issues/241/' } });
  expect(() => router.accept(external)).toThrow('Unsafe event');
  expect(db.routing.observations()).toEqual([]);
  db.routing.accept(external, () => null);
  router.recover();
  expect(db.runs.list()).toHaveLength(0);
  expect(observed).not.toHaveBeenCalled();
  expect(db.routing.get(rule.id)).toEqual(paymentRule);
});

it('deduplicates 300 deliveries per destination across midnight, observes independent state and reopens the window', () => {
  router.save({ ...paymentRule, id: 'other', revision: 0, priority: 8, workflowId: 'second' });
  const runs = router.route(event);
  for (let i = 0; i < 299; i++) expect(router.route(event)).toEqual(runs);
  expect(db.runs.list()).toHaveLength(2);
  expect(db.runs.queued().map(item => item.workflowId)).toEqual(['second', 'sentry-fix']);
  expect(observed).toHaveBeenCalledOnce();
  expect(router.route({ ...event, time: '2026-01-02T00:01:00Z' })).toEqual([]);
  expect(router.route(normalizeIssue({ ...issue, status: 'resolved' }))).toEqual([]);
  expect(observed).toHaveBeenCalledTimes(3);
  expect(router.route(normalizeIssue({ ...issue, level: 'fatal' }))).toHaveLength(2);
  expect(router.route({ ...event, time: '2026-01-02T23:59:00Z' })).toHaveLength(2);
  expect(db.runs.list()).toHaveLength(6);
  expect(db.routing.observations()).toEqual([]);
});

it('survives a crash after delivery but before the cursor is committed, without duplicating a destination', async () => {
  let crash = true;
  const source = () => createSentryPoller({
    minutes: 1, onError: vi.fn(), read: async () => ({ issues: [issue], more: false, next: 'sample:241' }),
    cursor: { read: db.sentry.read, save(before, next) {
      if (crash) throw new Error('Restart');
      db.sentry.save(before, next);
    } },
    publish: router.accept,
  });
  const first = source();
  await expect(first.poll()).rejects.toThrow('Restart');
  expect(db.sentry.read()).toBeNull();
  const original = db.runs.list()[0]!;
  await first.close();
  db.close();
  crash = false;
  await boot();
  const second = source();
  await second.poll();
  await second.close();
  expect(db.runs.list()).toEqual([original]);
  expect(db.sentry.read()).toBe('sample:241');
  expect(observed).toHaveBeenCalledOnce();
});

it('requires an inbox decision for a stricter overlapping rule and rejects changes and stale decisions', () => {
  const ask: RouteRule = { ...paymentRule, id: 'strict', revision: 0, inbox: 'ask', priority: 1 };
  const saved = router.save(ask);
  expect(() => router.save(ask)).toThrow('Stale');
  expect(router.route(event)).toHaveLength(1);
  expect(db.runs.list()).toHaveLength(0);
  const [card] = db.commands.list();
  const decide = ({ id, digest, version }: NonNullable<typeof card>) => commands.decide({ id, digest, version, decision: 'approve' });
  router.save({ ...saved, priority: 9 });
  expect(decide(card!).status).toBe('expired');
  expect(db.runs.list()).toHaveLength(0);
  router.route(normalizeIssue({ ...issue, id: '242', shortId: 'PAY-242' }));
  const fresh = db.commands.list()[0]!;
  expect(decide(fresh).status).toBe('approved');
  expect(db.runs.list()).toHaveLength(1);
  expect(db.runs.list()[0]?.priority).toBe(9);
  expect(() => decide(fresh)).toThrow();
});

it('observes a newly resolved object without a run and retries unavailable destinations independently', () => {
  available = false;
  expect(router.route(event)).toEqual([]);
  expect(observed).toHaveBeenCalledOnce();
  expect(db.runs.list()).toHaveLength(0);
  available = true;
  router.recover();
  expect(db.runs.list()).toHaveLength(1);
  observed.mockImplementationOnce(() => { throw new Error('Observer interrupted'); });
  const next = normalizeIssue({ ...issue, id: '242', shortId: 'PAY-242' });
  expect(() => router.route(next)).toThrow('Observer interrupted');
  expect(db.runs.list()).toHaveLength(2);
  expect(db.routing.observations()).toHaveLength(1);
  router.recover();
  expect(db.routing.observations()).toHaveLength(0);
  expect(db.runs.list()).toHaveLength(2);
});


it('matches the entire title before applying any presentation limits and trusts a stable source fingerprint', () => {
  router.save({ ...paymentRule, revision: 0, id: 'protected', contains: 'оплата', inbox: 'ask' });
  for (const [n, title] of ['Оплата ' + 'а'.repeat(288), 'б'.repeat(310) + ' оплата'].entries()) {
    const input = normalizeIssue({ ...issue, id: String(310 + n), shortId: 'PAY-' + (310 + n), title });
    expect(router.route(input)[0]?.kind).toBe('card');
  }
  expect(db.runs.list()).toEqual([]);
  expect(db.commands.list()).toHaveLength(2);
  for (let i = 0; i < 300; i++) router.route(normalizeIssue({ ...issue, title: 'Request ' + i, fingerprint: ['unchanged'] }));
  expect(db.runs.list()).toHaveLength(1);
});

it('does not invent a run id after rejection or return the wrong destination', () => {
  router.save({ ...paymentRule, id: 'other', revision: 0, priority: 8, workflowId: 'second' });
  router.save({ ...paymentRule, inbox: 'ask' });
  const results = router.route(event);
  expect(results[0]).toMatchObject({ kind: 'run', workflowId: 'second' });
  expect(results[1]).toMatchObject({ kind: 'card', workflowId: 'sentry-fix' });
  const { id, version, digest } = db.commands.list()[0]!;
  commands.decide({ id, version, digest, decision: 'reject' });
  expect(router.route(event)).toEqual([results[0]]);
});

it('persists an approved request across a crash between confirmation and enqueue', async () => {
  router.save({ ...paymentRule, inbox: 'ask' });
  router.route(event);
  const { id, version, digest } = db.commands.list()[0]!;
  expect(db.commands.decide({ id, version, digest, decision: 'approve' }, true).status).toBe('applying');
  db.close();
  await boot();
  available = false;
  router.recover();
  expect(db.commands.get(id).status).toBe('applying');
  available = true;
  router.recover();
  router.recover();
  expect(db.commands.get(id).status).toBe('approved');
  expect(db.runs.list()).toHaveLength(1);
});


it('keeps the full title when an approved event later needs computer permission', () => {
  router.save({ ...paymentRule, inbox: 'ask' });
  const title = 'А'.repeat(320);
  router.route(normalizeIssue({ ...issue, title }));
  const { id, version, digest } = db.commands.list()[0]!;
  commands.decide({ id, version, digest, decision: 'approve' });
  const run = db.runs.claim(1, ['sentry-fix'])!;
  db.runs.begin(run.id, 'permission');
  expect(db.inbox.create(run.id, { kind: 'computer', threadId: crypto.randomUUID(), action: 'Тест' }).title).toBe(title);
});

it('defers a full inbox independently from immediate work and retries the saved destination when space opens', () => {
  router.save({ ...paymentRule, inbox: 'ask', priority: 9 });
  for (let i = 0; i < 100; i++) router.route(normalizeIssue({ ...issue, id: String(i + 100), shortId: 'PAY-' + (i + 100) }));
  router.save({ ...paymentRule, id: 'other', revision: 0, priority: 2, workflowId: 'second' });
  expect(router.route(event)).toEqual([expect.objectContaining({ kind: 'run', workflowId: 'second' })]);
  expect(db.routing.deliveries()).toHaveLength(1);
  router.recover();
  expect(db.runs.list()).toHaveLength(1);
  const { id, version, digest } = db.commands.list()[0]!;
  commands.decide({ id, version, digest, decision: 'reject' });
  router.flush();
  expect(db.routing.deliveries()).toHaveLength(0);
  expect(router.route(event)).toContainEqual(expect.objectContaining({ kind: 'card', workflowId: 'sentry-fix' }));
  expect(db.runs.list()).toHaveLength(1);
});
