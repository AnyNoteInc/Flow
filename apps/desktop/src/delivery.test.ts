import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage, type Storage } from '@flow/db';
import type { SampleWorktree } from '@flow/engine';
import { authorizeReplayDelivery, recordedGitLab, replayTarget } from '@flow/integrations';
import { afterEach, expect, it, vi } from 'vitest';
import { replayDelivery } from './delivery';

const migrationsFolder = join(import.meta.dirname, '../../../packages/db/migrations');
let home: string;
let db: Storage | undefined;
afterEach(async () => {
  db?.close();
  db = undefined;
  await rm(home, { force: true, recursive: true });
});

async function prepare(shortId = 'PAY-241', destination = {}, link = 'https://sentry.invalid/issues/241/') {
  home = await mkdtemp(join(tmpdir(), 'flow-receipts-'));
  await Promise.all(['state', 'backups'].map(folder => mkdir(join(home, folder))));
  const storage = db = await openStorage(home, { migrationsFolder, mode: 'replay', authorizeDelivery: authorizeReplayDelivery });
  const { runs, inbox } = storage;
  const { run } = runs.enqueue('sentry-fix', {
    source: 'sentry', key: 'demo', project: 'billing', title: 'Повторная оплата', time: new Date().toISOString(),
    issue: { type: 'issue.created', shortId, externalId: '241', link,
      fingerprint: 'c'.repeat(64) },
  });
  runs.claim(1, ['sentry-fix']);
  runs.begin(run.id, 'approval');
  const target = { ...replayTarget(run.id), ...destination };
  const work = {
    round: 2, diff: '+ reviewed', report: 'Updated', tests: ['Single charge'], review: 'OK',
    verification: { mode: 'skipped' as const, message: 'Skipped', screenshots: [] },
  };
  const { id, version, digest } = inbox.create(run.id, {
    ...work, kind: 'change', issue: shortId, target, draft: 'Reply', project: 'billing',
  });
  runs.wait(run.id);
  inbox.decideAndResume({ id, version, digest, decision: 'approve' });
  runs.claim(1, ['sentry-fix']);
  const step = runs.begin(run.id, 'publish');
  const commit = vi.fn(async () => 'e'.repeat(40));
  const tree: SampleWorktree = { path: home, branch: target.branch, commit, apply: vi.fn(), verifyDiff: vi.fn(), close: vi.fn() };
  const push = vi.fn(recordedGitLab.push);
  const open = vi.fn(recordedGitLab.open);
  const evidence = vi.fn(async () => {});
  const client = replayDelivery(storage, evidence, { push, open });
  const controller = new AbortController();
  const publish = (diff = work.diff, proof = digest) =>
    client.publish(run, { ...work, diff, branch: tree.branch }, tree, proof, controller.signal);
  return { storage, controller, run, step, digest, client, publish, commit, evidence, push, open };
}

it('repeats the publication step without duplicating a push or an MR, including a retry after a partial reply', async () => {
  const { publish, commit, push, open, client, run, storage, step, digest } = await prepare();
  open.mockImplementationOnce(() => { throw new Error('Simulated timeout'); });
  await expect(publish()).rejects.toThrow('Simulated timeout');
  expect(storage.deliveries.read(run.id)?.stage).toBe('push');
  await expect(publish()).resolves.toContain('!241');
  await expect(publish()).resolves.toContain('!241');
  expect(commit).toHaveBeenCalledWith('+ reviewed', expect.any(Function));
  expect(push).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[0]).toEqual(open.mock.calls[1]);
  storage.runs.complete(step.id);
  storage.runs.begin(run.id, 'draft');
  expect(client.draft(run, digest)).toBe(client.draft(run, digest));
  expect(storage.deliveries.drafts()).toHaveLength(1);
});

it('refuses a changed diff, invalid proof, modified screenshot or cancellation while the commit is being checked', async () => {
  const { controller, publish, commit, push, open, storage, run, evidence } = await prepare();
  await expect(publish('+ unrelated')).rejects.toThrow('Reviewed changes differ');
  await expect(publish(undefined, '0'.repeat(64))).rejects.toThrow('Reviewed changes differ');
  evidence.mockRejectedValueOnce(new Error('Missing evidence'));
  await expect(publish()).rejects.toThrow('Missing evidence');
  expect(commit).not.toHaveBeenCalled();
  commit.mockImplementationOnce(async () => { controller.abort(); return 'd'.repeat(40); });
  await expect(publish()).rejects.toThrow();
  expect(push).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(storage.deliveries.read(run.id)).toBeUndefined();
});

it('rejects a substituted issue origin before the first local commit', async () => {
  const { publish, commit, push, open } = await prepare('PAY-241', {}, 'https://issues.example.org/issues/241/');
  await expect(publish()).rejects.toThrow('Missing delivery authorization');
  for (const effect of [commit, push, open]) expect(effect).not.toHaveBeenCalled();
});

it('stops an unsupported issue before a local commit', async () => {
  const { publish, commit, push, open } = await prepare('PAY-ABC');
  await expect(publish()).rejects.toThrow('Missing delivery authorization');
  expect(commit).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});


it.each([{ repository: 'other/team' }, { channel: 'elsewhere' }, { base: 'release' }, { branch: 'flow/other' }])(
  'keeps the rehearsal perimeter at the adapter before commit (%o)', async target => {
    const { publish, commit, push, open } = await prepare('PAY-241', target);
    await expect(publish()).rejects.toThrow('Missing delivery authorization');
    expect(commit).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
