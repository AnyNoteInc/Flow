import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { graphDigest } from '@flow/config';
import { openTeamStore, type TeamStore } from '@flow/db';
import type { WorkflowEngine } from '@flow/engine';
import { summaryGraph, teamProtocolVersion, type TeamServerConfig, type VersionedWorkflow } from '@flow/shared';
import { publications, startTeamServer, type TeamServer } from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
const config: TeamServerConfig = {
  listen: { host: '127.0.0.1', port: 0 }, tls: null, n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n-api}' }, enrollmentHours: 24,
};
let root: string;
let store: TeamStore;
let server: TeamServer;
let calls: string[];
let failing: boolean;
const logs: string[] = [];
const engine: WorkflowEngine = {
  async install(input) {
    calls.push('install ' + input.revision);
    if (failing) throw new Error('n8n down');
    return { id: 'wf' + input.revision, path: 'p', name: input.graph.id, version: { revision: input.revision, digest: input.digest } };
  },
  async active() { return true; },
  async activate(id, active) { calls.push((active ? 'activate ' : 'deactivate ') + id); },
  async clear(workflow) { calls.push('clear ' + workflow); },
};

function version(revision: number, team = true): VersionedWorkflow {
  const graph = { ...summaryGraph('team-digest', 'billing', 'billing'), name: 'Разбор ' + revision, ...(team ? { deployment: 'team' as const } : {}) };
  return { revision, digest: graphDigest(graph), graph };
}
const url = (path: string) => 'http://127.0.0.1:' + server.port + path;
function post(path: string, body: unknown, token?: string) {
  return fetch(url(path), { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } });
}
async function enroll(name = 'Анна') {
  const code = store.issueCode({ id: store.userId(name), name }, 24);
  const response = await post('/v1/enroll', { protocol: teamProtocolVersion, code, device: 'MacBook', platform: 'darwin', appVersion: '0.5.0' });
  expect(response.status).toBe(200);
  return { code, ...(await response.json() as { token: string; deviceId: string; server: string }) };
}
const card = (n: number) => ({ id: '0b0f6c4e-2a7e-4f43-8f5e-7f3f0c9d1a2' + n, digest: String(n).repeat(64) });
const publish = (token: string, item: VersionedWorkflow, n: number, previous: VersionedWorkflow | null, action = 'publish') =>
  post('/v1/publications', { protocol: teamProtocolVersion, card: card(n), action, version: item,
    previous: previous && { revision: previous.revision, digest: previous.digest } }, token);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-server-'));
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  store = openTeamStore(join(root, 'state', 'team.db'), { migrationsFolder: migrations });
  calls = [];
  failing = false;
  logs.length = 0;
  server = await startTeamServer({ config, store, version: '0.1.0', publications: publications({ store, engine, home: root }),
    logger: { log: (level, event, msg, context) => logs.push(JSON.stringify({ level, event, msg, context })) } });
});
afterEach(async () => {
  await server.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

it('enrolls a device once per code and authenticates it by token', async () => {
  const { code, token, server: id } = await enroll();
  expect(id).toBe(store.server);
  const again = await post('/v1/enroll', { protocol: teamProtocolVersion, code, device: 'Other', platform: 'darwin', appVersion: '0.5.0' });
  expect(again.status).toBe(401);
  expect((await fetch(url('/v1/me'))).status).toBe(401);
  const me = await fetch(url('/v1/me'), { headers: { authorization: 'Bearer ' + token } });
  expect(await me.json()).toMatchObject({ server: id, user: { name: 'Анна' } });
  for (let i = 0; i < 9; i++) await post('/v1/enroll', { protocol: teamProtocolVersion, code: 'AAAA-BBBB-CCCC-DDDD', device: 'x', platform: 'darwin', appVersion: '0.5.0' });
  expect((await post('/v1/enroll', {})).status).toBe(429);
  expect(logs.join('\n')).not.toContain(token);
  expect(logs.join('\n')).not.toContain(code);
});

it('deploys an approved team copy once, refuses stale or forged ones and keeps a private file', async () => {
  const { token } = await enroll();
  const first = version(1);
  expect((await publish('flt_' + 'x'.repeat(43), first, 1, null)).status).toBe(401);
  expect((await publish(token, version(1, false), 1, null)).status).toBe(400);
  expect((await publish(token, { ...first, digest: 'f'.repeat(64) }, 1, null)).status).toBe(400);
  const response = await publish(token, first, 1, null);
  expect(await response.json()).toEqual({ protocol: 1, workflowId: 'team-digest', version: { revision: 1, digest: first.digest }, status: 'active' });
  expect(calls).toEqual(['clear team-digest', 'install 1', 'activate wf1']);
  const file = join(root, 'workflows', 'team-digest.json');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(first.graph);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  // A lost reply: the same card again is answered without a second deployment.
  expect((await publish(token, first, 1, null)).status).toBe(200);
  expect(calls).toHaveLength(3);
  const second = version(2);
  expect((await publish(token, second, 2, null)).status).toBe(409);
  expect((await publish(token, second, 2, first)).status).toBe(200);
  expect((await publish(token, first, 3, second)).status).toBe(409);
  const status = await fetch(url('/v1/publications/team-digest'), { headers: { authorization: 'Bearer ' + token } });
  expect(await status.json()).toMatchObject({ version: { revision: 2 }, status: 'active', stage: 'applied' });
});

it('leaves the last applied version in place after an engine failure and lets the same publication retry', async () => {
  const { token } = await enroll();
  const first = version(1);
  await publish(token, first, 1, null);
  failing = true;
  const second = version(2);
  expect((await publish(token, second, 2, first)).status).toBe(502);
  expect(store.current('team-digest')).toEqual({ revision: 1, digest: first.digest });
  failing = false;
  expect((await publish(token, second, 2, first)).status).toBe(200);
  const off = await publish(token, second, 4, second, 'unpublish');
  expect(await off.json()).toMatchObject({ status: 'inactive' });
  expect(calls.slice(-1)).toEqual(['clear team-digest']);
  expect(logs.some(line => line.includes('team.publish.rejected'))).toBe(true);
});

it('lets only the owner change or read a team workflow, from any of their devices', async () => {
  const anna = await enroll();
  const laptop = await enroll();
  const boris = await enroll('Борис');
  const first = version(1);
  expect((await publish(anna.token, first, 1, null)).status).toBe(200);
  expect((await publish(boris.token, version(2), 2, first)).status).toBe(403);
  const hidden = await fetch(url('/v1/publications/team-digest'), { headers: { authorization: 'Bearer ' + boris.token } });
  expect(hidden.status).toBe(404);
  expect((await publish(laptop.token, version(2), 2, first)).status).toBe(200);
  expect(store.publication('team-digest')?.owner).toBe(store.userId('Анна'));
  expect(store.revoke(laptop.deviceId)).toBe(true);
  expect((await publish(laptop.token, version(3), 3, version(2))).status).toBe(401);
});

it('refuses what a revoked device left waiting, limits publications per user and keys logged addresses (S5-14)', async () => {
  await server.close();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const slow: WorkflowEngine = { ...engine, async install(input) { if (input.revision === 1) await held; return engine.install(input); } };
  server = await startTeamServer({ config, store, version: '0.1.0', publications: publications({ store, engine: slow, home: root }),
    logger: { log: (level, event, msg, context) => logs.push(JSON.stringify({ level, event, msg, context })) } });
  const anna = await enroll();
  const first = publish(anna.token, version(1), 1, null);
  await expect.poll(() => calls.includes('clear team-digest')).toBe(true);
  const queued = publish(anna.token, version(2), 2, version(1));
  expect(store.revoke(anna.deviceId)).toBe(true);
  release();
  expect((await first).status).toBe(200);
  // The second publication waited behind the first; the device was revoked meanwhile.
  expect((await queued).status).toBe(401);
  expect(store.publication('team-digest')?.version.revision).toBe(1);

  const boris = await enroll('Борис');
  const answers: number[] = [];
  for (let n = 0; n < 11; n++) answers.push((await publish(boris.token, version(1), n, version(1))).status);
  expect(answers.slice(0, 10).every(status => status === 403)).toBe(true);
  expect(answers[10]).toBe(429);

  expect((await post('/v1/enroll', { protocol: teamProtocolVersion, code: 'ABCD-EFGH-JKMN-PQRS', device: 'x', platform: 'darwin', appVersion: '0.5.0' })).status).toBe(401);
  const rejected = logs.map(line => JSON.parse(line)).find(line => line.event === 'team.enroll.rejected');
  const from = rejected.context.data.from as string;
  expect(from).toMatch(/^[0-9a-f]{12}$/);
  for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '::1'])
    expect(from).not.toBe(createHash('sha256').update(address).digest('hex').slice(0, 12));
});
