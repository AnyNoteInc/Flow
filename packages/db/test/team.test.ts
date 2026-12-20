import { randomUUID as randomCard } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { summaryGraph } from '@flow/shared';
import { openTeamStore, type TeamStore } from '../src/index.js';

const migrationsFolder = join(import.meta.dirname, '..', 'migrations', 'team');
const user = { id: '7f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f', name: 'Анна' };
let root: string;
let clock: number;
let store: TeamStore;
const open = () => openTeamStore(join(root, 'state', 'team.db'), { migrationsFolder, now: () => clock });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-'));
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  clock = Date.parse('2026-12-19T09:00:00Z');
  store = open();
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

it('exchanges a code once for a device token and stores neither in the clear', () => {
  const code = store.issueCode(user, 24);
  const enrolled = store.enroll(code, 'MacBook Анны')!;
  expect(enrolled.device.user).toEqual(user);
  expect(store.enroll(code, 'Second')).toBeUndefined();
  expect(store.device(enrolled.token)?.id).toBe(enrolled.device.id);
  const expired = store.issueCode(user, 1);
  clock += 3_600_000;
  expect(store.enroll(expired, 'Late')).toBeUndefined();
  store.close();
  const raw = readFileSync(join(root, 'state', 'team.db')).toString('latin1');
  expect(raw).not.toContain(code);
  expect(raw).not.toContain(enrolled.token);
  store = open();
  expect(store.device(enrolled.token)?.id).toBe(enrolled.device.id);
  expect(store.revoke(enrolled.device.id)).toBe(true);
  expect(store.device(enrolled.token)).toBeUndefined();
  expect(store.device('flt_' + 'x'.repeat(43))).toBeUndefined();
  expect(store.userId('Анна')).toBe(user.id);
  expect(store.userId('Борис')).not.toBe(user.id);
  const pending = store.issueCode(user, 24);
  expect(store.revokeCodes('Анна')).toBe(2);
  expect(store.enroll(pending, 'Late')).toBeUndefined();
  expect(store.devices()).toEqual([expect.objectContaining({ id: enrolled.device.id, user: 'Анна', revoked: true })]);
});

it('keeps one publication per workflow and reports only an applied copy as current', () => {
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const graph = { ...summaryGraph('team-digest', 'billing', 'billing'), deployment: 'team' as const };
  const version = { revision: 1, digest: 'a'.repeat(64), graph };
  const card = { id: '0b0f6c4e-2a7e-4f43-8f5e-7f3f0c9d1a22', digest: 'b'.repeat(64) };
  store.savePublication({ version, card, action: 'publish', stage: 'applying', engineId: null, deviceId: device.id, owner: user.id });
  expect(store.current('team-digest')).toBeNull();
  store.savePublication({ version, card, action: 'publish', stage: 'applied', engineId: 'abc', deviceId: device.id, owner: user.id });
  expect(store.current('team-digest')).toEqual({ revision: 1, digest: 'a'.repeat(64) });
  expect(store.publication('team-digest')).toMatchObject({ engineId: 'abc', stage: 'applied', version: { graph } });
  expect(store.publications()).toEqual(['team-digest']);
  const next = { ...version, revision: 2, digest: 'c'.repeat(64) };
  store.savePublication({ version: next, card, action: 'publish', stage: 'applying', engineId: null, deviceId: device.id, owner: user.id });
  expect(store.recover()).toBe(1);
  expect(store.publication('team-digest')?.stage).toBe('failed');
  expect(store.current('team-digest')).toEqual({ revision: 1, digest: 'a'.repeat(64) });
  const server = store.server;
  store.close();
  store = open();
  expect(store.server).toBe(server);
});

it('binds a dispatched run to the first execution that reports for it', () => {
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const graph = { ...summaryGraph('team-agent', 'billing', 'billing'), deployment: 'team' as const };
  const card = { id: '0b0f6c4e-2a7e-4f43-8f5e-7f3f0c9d1a23', digest: 'b'.repeat(64) };
  store.savePublication({ version: { revision: 1, digest: 'a'.repeat(64), graph }, card, action: 'publish', stage: 'applied',
    engineId: 'n8n-1', deviceId: device.id, owner: user.id });
  const runId = '5d9b0c1e-7f1a-4b6e-9c2d-3e4f5a6b7c8d';
  store.addRun({ runId, workflowId: 'team-agent', revision: 1, engineId: 'n8n-1' });
  expect(() => store.addRun({ runId, workflowId: 'team-agent', revision: 1, engineId: 'n8n-1' })).toThrow();
  expect(() => store.addRun({ runId: 'a6b7c8d9-0000-4000-8000-000000000000', workflowId: 'missing', revision: 1, engineId: 'x' })).toThrow();
  expect(store.run(runId)).toEqual({ runId, workflowId: 'team-agent', revision: 1, engineId: 'n8n-1', executionId: null, status: 'started', phase: 'running', createdAt: clock, input: null });
  expect(store.bindRun(runId, '41')).toBe(true);
  expect(store.bindRun(runId, '41')).toBe(true);
  expect(store.bindRun(runId, '42')).toBe(false);
  expect(store.run(runId)?.executionId).toBe('41');
  expect(store.run('00000000-0000-4000-8000-000000000000')).toBeUndefined();
  expect(store.claimStep(runId, 'summary')).toBe(true);
  expect(store.claimStep(runId, 'summary')).toBe(false);
  store.finishStep(runId, 'summary', 'failed');
  expect(store.claimStep(runId, 'summary')).toBe(true);
  expect(store.recoverSteps()).toBe(1);
  // The thread was lost with the core: its run cannot go on.
  expect(store.run(runId)?.phase).toBe('interrupted');
  expect(store.claimStep(runId, 'summary')).toBe(true);
  store.finishStep(runId, 'summary', 'done');
  expect(store.claimStep(runId, 'summary')).toBe(false);
  const failed = 'b6c7d8e9-0000-4000-8000-000000000001';
  store.addRun({ runId: failed, workflowId: 'team-agent', revision: 1, engineId: 'n8n-1' });
  store.failRun(failed);
  expect(store.bindRun(failed, '50')).toBe(false);
  expect(store.run(failed)).toMatchObject({ status: 'failed', executionId: null });
  clock += 8 * 86_400_000;
  expect(store.pruneRuns(7 * 86_400_000)).toBe(2);
  expect(store.run(runId)).toBeUndefined();
});

it('starts a trigger at most once unless its run never reached the engine', () => {
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const graph = { ...summaryGraph('team-hook', 'billing', 'billing'), deployment: 'team' as const };
  const card = { id: '0b0f6c4e-2a7e-4f43-8f5e-7f3f0c9d1a24', digest: 'b'.repeat(64) };
  store.savePublication({ version: { revision: 1, digest: 'a'.repeat(64), graph }, card, action: 'publish', stage: 'applied',
    engineId: 'n8n-1', deviceId: device.id, owner: user.id });
  expect(store.appliedAt('team-hook')).toBe(clock);
  expect(store.appliedAt('missing')).toBeUndefined();
  const key = 'relay:7:team-hook';
  expect(store.triggered(key)).toBe(false);
  const first = 'c1d2e3f4-0000-4000-8000-000000000001';
  // Recorded, but the core fell before the run row: the trigger may start again.
  store.recordTrigger(key, 'team-hook', first);
  expect(store.triggered(key)).toBe(false);
  store.addRun({ runId: first, workflowId: 'team-hook', revision: 1, engineId: 'n8n-1', input: 'sentry · issue · billing' });
  expect(store.triggered(key)).toBe(true);
  expect(store.run(first)?.input).toBe('sentry · issue · billing');
  store.failRun(first);
  expect(store.triggered(key)).toBe(false);
  const second = 'c1d2e3f4-0000-4000-8000-000000000002';
  store.recordTrigger(key, 'team-hook', second);
  store.addRun({ runId: second, workflowId: 'team-hook', revision: 1, engineId: 'n8n-1' });
  expect(store.bindRun(second, '9')).toBe(true);
  expect(store.triggered(key)).toBe(true);
  clock += 8 * 86_400_000;
  store.pruneRuns(7 * 86_400_000);
  expect(store.triggered(key)).toBe(false);
});

it('keeps team cards behind one cursor and accepts one decision of the owner on the shown version', () => {
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const graph = { ...summaryGraph('team-card', 'billing', 'billing'), deployment: 'team' as const };
  store.savePublication({ version: { revision: 1, digest: 'a'.repeat(64), graph }, card: { id: '0b0f6c4e-2a7e-4f43-8f5e-7f3f0c9d1a24', digest: 'b'.repeat(64) },
    action: 'publish', stage: 'applied', engineId: 'n8n-2', deviceId: device.id, owner: user.id });
  const runId = '6e0c1d2f-8a2b-4c7f-9d3e-4f5a6b7c8d9e';
  store.addRun({ runId, workflowId: 'team-card', revision: 1, engineId: 'n8n-2' });
  const content = { kind: 'report' as const, workflow: 'team-card', step: 'Сводка Codex', report: 'Две ошибки повторяют сбой оплаты.' };
  const card = store.inbox.create({ runId, nodeId: 'approval-1', title: 'Утренняя сводка', content, resumeCipher: 'sealed' });
  expect(card).toMatchObject({ status: 'pending', version: 1, sequence: 1, location: 'team', server: store.server, content });
  expect(() => store.inbox.create({ runId, nodeId: 'approval-1', title: 'x', content, resumeCipher: 'sealed' })).toThrow();
  expect(store.inbox.page(user.id, 0, 50).map(item => item.id)).toEqual([card.id]);
  expect(store.inbox.page(user.id, 1, 50)).toEqual([]);
  expect(store.inbox.page('someone-else', 0, 50)).toEqual([]);
  const base = { id: card.id, version: 1, digest: card.digest, decision: 'approve' as const, user: user.id, device: device.id, startedAfter: 0 };
  expect(store.inbox.access(card.id, 'someone-else')).toBeUndefined();
  expect(store.inbox.access(card.id, user.id)).toMatchObject({ status: 'started', executionId: null });
  // A run older than the decision window is stale.
  expect(store.inbox.decide({ ...base, startedAfter: Date.now() + 86_400_000 })).toEqual({ ok: false, reason: 'stale' });
  expect(store.inbox.decide({ ...base, user: 'someone-else' })).toEqual({ ok: false, reason: 'unknown' });
  expect(store.inbox.decide({ ...base, digest: 'f'.repeat(64) })).toEqual({ ok: false, reason: 'stale' });
  expect(store.inbox.decide({ ...base, version: 2 })).toEqual({ ok: false, reason: 'stale' });
  expect(store.inbox.readDecision(runId, 'approval-1')).toBeUndefined();
  const decided = store.inbox.decide(base);
  expect(decided).toMatchObject({ ok: true, card: { status: 'approved', version: 2, sequence: 2 } });
  expect(store.inbox.decide(base)).toEqual({ ok: false, reason: 'stale' });
  expect(store.inbox.decide({ ...base, decision: 'reject' })).toEqual({ ok: false, reason: 'stale' });
  expect(store.inbox.page(user.id, 1, 50)).toEqual([expect.objectContaining({ id: card.id, status: 'approved', sequence: 2 })]);
  expect(store.inbox.unresumed()).toEqual([{ id: card.id, runId, cipher: 'sealed' }]);
  expect(store.inbox.resumeFailed(card.id)).toBe(1);
  expect(store.inbox.resumeFailed(card.id)).toBe(2);
  // The decision step reads the outcome once; reading it proves the resume and drops the address.
  expect(store.inbox.readDecision(runId, 'approval-1')).toBe('approved');
  expect(store.inbox.unresumed()).toEqual([]);
  expect(store.inbox.readDecision(runId, 'approval-1')).toBeUndefined();
  expect(store.inbox.expire(card.id)).toBeUndefined();
  expect(store.inbox.head()).toBe(2);

  // A card whose run can no longer continue expires with a new sequence and no address.
  const other = '7f1d2e3c-9b8a-4d6c-8e5f-1a2b3c4d5e6f';
  store.addRun({ runId: other, workflowId: 'team-card', revision: 1, engineId: 'n8n-2' });
  const lost = store.inbox.create({ runId: other, nodeId: 'approval-1', title: 'Утренняя сводка', content, resumeCipher: 'sealed' });
  expect(store.inbox.decide({ ...base, id: lost.id, digest: lost.digest })).toMatchObject({ ok: true });
  expect(store.inbox.expire(lost.id)).toMatchObject({ status: 'expired', version: 3, sequence: 5 });
  expect(store.inbox.expire(lost.id)).toBeUndefined();
  expect(store.inbox.unresumed()).toEqual([]);
  expect(store.inbox.readDecision(other, 'approval-1')).toBeUndefined();
  expect(store.inbox.head()).toBe(5);
  store.close();
  expect(readFileSync(join(root, 'state', 'team.db')).toString('latin1')).not.toContain('signature=');
  store = open();
  expect(store.inbox.get(card.id)?.digest).toBe(decided.ok ? decided.card.digest : '');
});

it('follows the phase of each run and shows a user only the runs of their workflows (S5-10)', () => {
  const { device } = store.enroll(store.issueCode(user, 24), 'Desk')!;
  const other = { id: '8a9b0c1d-2e3f-4a5b-9c6d-7e8f9a0b1c2d', name: 'Борис' };
  const publish = (id: string, owner: string, engineId: string) => store.savePublication({
    version: { revision: 1, digest: 'a'.repeat(64), graph: { ...summaryGraph(id, 'billing', 'billing'), deployment: 'team' as const } },
    card: { id: randomCard(), digest: 'b'.repeat(64) }, action: 'publish', stage: 'applied', engineId, deviceId: device.id, owner });
  publish('team-mine', user.id, 'n8n-1');
  publish('team-theirs', other.id, 'n8n-2');
  const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003'];
  store.addRun({ runId: ids[0]!, workflowId: 'team-mine', revision: 1, engineId: 'n8n-1' });
  store.bindRun(ids[0]!, '41');
  store.claimStep(ids[0]!, 'summary');
  store.finishStep(ids[0]!, 'summary', 'done', 'Готово.', 'agent-1');
  clock += 1_000;
  store.addRun({ runId: ids[1]!, workflowId: 'team-mine', revision: 1, engineId: 'n8n-1' });
  store.failRun(ids[1]!);
  store.addRun({ runId: ids[2]!, workflowId: 'team-theirs', revision: 1, engineId: 'n8n-2' });
  store.bindRun(ids[2]!, '43');

  expect(store.dueRuns(clock, 10).map(run => run.runId)).toEqual([ids[0], ids[2]]);
  expect(store.running()).toBe(2);
  expect(store.setPhase(ids[0]!, 'waiting')).toBe(true);
  expect(store.dueRuns(clock, 10).map(run => run.runId)).toEqual([ids[2]]);
  clock += 1_000;
  expect(store.setPhase(ids[0]!, 'completed')).toBe(true);
  expect(store.setPhase(ids[0]!, 'running')).toBe(false);
  expect(store.setPhase(ids[1]!, 'completed')).toBe(false);

  const mine = store.runsOf(user.id, 10);
  expect(mine.map(run => [run.runId, run.phase])).toEqual([[ids[1], 'failed'], [ids[0], 'completed']]);
  expect(mine[1]).toMatchObject({ node: 'summary', host: 'agent-1', finishedAt: clock, card: null, graph: { id: 'team-mine' } });
  expect(store.totalsOf(user.id, clock - 86_400_000)).toMatchObject({ completed: 1, failed: 1, running: 0 });
  expect(store.runsOf(other.id, 10).map(run => run.runId)).toEqual([ids[2]]);
  expect(store.running()).toBe(1);
  // A checked run without news waits for the next pass; a run never bound is failed after a while.
  store.touchRun(ids[2]!);
  expect(store.dueRuns(clock, 10)).toEqual([]);
  const orphan = '10000000-0000-4000-8000-000000000004';
  store.addRun({ runId: orphan, workflowId: 'team-mine', revision: 1, engineId: 'n8n-1' });
  expect(store.abandonRuns(60_000)).toBe(0);
  clock += 61_000;
  expect(store.abandonRuns(60_000)).toBe(1);
  expect(store.run(orphan)).toMatchObject({ status: 'failed', phase: 'failed' });
  // Old finished runs leave the totals; open ones stay whatever their age.
  clock += 2 * 86_400_000;
  expect(store.totalsOf(user.id, clock - 86_400_000)).toMatchObject({ completed: 0, failed: 0 });
  expect(store.totalsOf(other.id, clock - 86_400_000)).toMatchObject({ running: 1 });
  // S5-14: the administrator frees an id with its runs; not while a run is open.
  expect(store.userName(user.id)).toBe(user.name);
  expect(store.userName(other.id)).toBeUndefined();
  expect(store.releasePublication('team-theirs')).toBe('busy');
  expect(store.releasePublication('team-mine')).toBe('released');
  expect(store.publication('team-mine')).toBeUndefined();
  expect(store.runsOf(user.id, 10)).toEqual([]);
  expect(store.run(ids[0]!)).toBeUndefined();
  expect(store.releasePublication('team-mine')).toBe('unknown');
  expect(store.deviceActive(device.id)).toBe(true);
  store.revoke(device.id);
  expect(store.deviceActive(device.id)).toBe(false);
});
