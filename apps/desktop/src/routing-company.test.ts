import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStorage, type Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { companyIssueMatches, normalizeIssue } from '@flow/integrations';
import { summaryGraph, type RoutedEvent, type SentryIssue } from '@flow/shared';
import { commandReview } from './command-review';
import { workflowCatalog } from './workflow-catalog';
import { eventRouting, paymentRule } from './routing';

// S6-17.3a: routing outside the test profile takes issues from the company's Sentry connection.
const sentry = { origin: 'https://sentry.company.test/', organization: 'company' };
const issue: SentryIssue = {
  id: '5521', shortId: 'BILLING-3F', project: { slug: 'billing-api' }, level: 'error', status: 'unresolved',
  title: 'TypeError: amount is undefined', firstSeen: '2026-12-20T09:00:00Z', lastSeen: '2026-12-20T09:00:00Z',
};
const link = 'https://sentry.company.test/organizations/company/issues/5521/';
let db: Storage, root: string, connection: typeof sentry | undefined;
let router: ReturnType<typeof eventRouting>;

beforeEach(async () => {
  connection = sentry;
  root = mkdtempSync(join(tmpdir(), 'flow-company-routing-'));
  for (const folder of ['state', 'backups', 'workflows']) mkdirSync(join(root, folder));
  db = await openStorage(root, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  const redactor = createRedactor();
  const catalog = workflowCatalog(root, db.graphs, redactor);
  const graph = summaryGraph('errors', 'billing-api', 'billing');
  graph.trigger = { kind: 'event', source: 'sentry', event: 'issue.created' };
  const { digest, revision } = catalog.save({ graph, expected: null });
  db.graphs.apply(graph.id, { digest, revision }, 'active');
  catalog.files.write(graph, false, null);
  router = eventRouting({ db, live: true, catalog, redactor, commands: commandReview(db, catalog, vi.fn(), vi.fn()), queue: { enqueue: db.runs.enqueue },
    deploy: { state: () => 'ready', enqueue: (workflow, version, input, priority, origin) => db.runs.enqueue(workflow, input!, priority, version, origin) },
    notify: vi.fn(), builtinReady: () => false, issues: (event: RoutedEvent) => companyIssueMatches(event, connection) });
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

it('routes an issue from the company Sentry to a published process, without the sample payment rule', () => {
  expect(db.routing.get(paymentRule.id)).toBeUndefined();
  router.save({ ...paymentRule, id: 'company-errors', revision: 0, project: 'billing-api', workflowId: 'errors', inbox: 'direct' });
  router.accept(normalizeIssue(issue, link));
  expect(db.runs.list().map(run => [run.workflowId, run.event.issue?.link])).toEqual([['errors', link]]);
});

it('refuses issues that point anywhere but the connection, and all of them without a connection', () => {
  for (const other of [undefined, 'https://sentry.invalid/issues/5521/', 'https://sentry.company.test/organizations/other/issues/5521/',
    'https://sentry.elsewhere.test/organizations/company/issues/5521/', 'https://sentry.company.test/organizations/company/issues/5522/']) {
    expect(() => router.accept(normalizeIssue(issue, other)), String(other)).toThrow();
  }
  connection = undefined;
  expect(() => router.accept(normalizeIssue(issue, link))).toThrow('Unsafe event');
  expect(db.runs.list()).toEqual([]);
});
