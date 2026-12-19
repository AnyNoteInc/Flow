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
  expect(store.run(runId)).toEqual({ runId, workflowId: 'team-agent', revision: 1, engineId: 'n8n-1', executionId: null, status: 'started', createdAt: clock });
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
