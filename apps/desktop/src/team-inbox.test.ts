import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { graphDigest } from '@flow/config';
import { openStorage, openTeamStore, type Storage, type TeamStore } from '@flow/db';
import { connectSteps, workflowDocument, type GraphNode, type TeamDecision, type TeamInboxItem } from '@flow/shared';
import { publications, sealer, startTeamServer, teamInbox as serverInbox, type TeamInboxService, type TeamServer } from '@flow/team-server';
import { teamInbox, type TeamInboxFailure, type TeamInboxTransport } from './team-inbox';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations');
const origin = 'http://n8n-main:5678';
const seal = sealer('s'.repeat(48));
const report = 'Тестовые ошибки сгруппированы: две повторяют сбой оплаты, одна связана с таймаутом корзины.';

let serverHome: string;
let home: string;
let store: TeamStore;
let server: TeamServer;
let inbox: TeamInboxService;
let token: string;
let db: Storage | undefined;
let pulls: number;
let execution = 40;
const logged: string[] = [];
const logs = { log: (_level: string, event: string) => { logged.push(event); } };
const quick = (_ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 5);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

function graph() {
  const nodes: GraphNode[] = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
/** A card the server makes while the run waits on the approval step. */
function card() {
  const runId = randomUUID();
  store.addRun({ runId, workflowId: 'stand-approval', revision: 1, engineId: 'wf-approval' });
  const executionId = String(++execution);
  store.bindRun(runId, executionId);
  const created = store.inbox.create({ runId, nodeId: 'approval-1', title: 'Одобрение на стенде',
    content: { kind: 'report', workflow: 'stand-approval', step: 'Сводка агента', report }, resumeCipher: seal.seal(origin + '/webhook-waiting/' + executionId + '?signature=' + 'e'.repeat(64), runId) });
  inbox.changed();
  return created;
}
const failure = (status: number): { failure: TeamInboxFailure } =>
  ({ failure: status === 401 ? 'unauthorized' : status === 404 ? 'unknown' : status === 409 ? 'stale' : 'unreachable' });
/** The request S5-09 sends through the connectors process, here straight to the core. */
const transport: TeamInboxTransport = {
  async page(after) {
    pulls++;
    const answer = await fetch('http://127.0.0.1:' + server.port + '/v1/inbox?after=' + after + '&wait=1',
      { headers: { authorization: 'Bearer ' + token } });
    return answer.ok ? answer.json() : failure(answer.status);
  },
  async decide(decision) {
    const answer = await fetch('http://127.0.0.1:' + server.port + '/v1/inbox/decisions', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(decision) });
    return answer.ok ? answer.json() : failure(answer.status);
  },
};
async function desktop() {
  db = await openStorage(home, { mode: 'replay', migrationsFolder: migrations });
  const seen: TeamInboxItem[] = [];
  const service = teamInbox({ db, logs, wait: quick, notify: item => seen.push(item),
    target: async () => ({ server: store.server, transport }) });
  return { service, seen };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}
const decision = (item: TeamInboxItem, patch: Partial<TeamDecision['decision']> = {}): TeamDecision =>
  ({ server: item.server, decision: { id: item.id, version: item.version, digest: item.digest, decision: 'approve', ...patch } });

beforeEach(async () => {
  serverHome = mkdtempSync(join(tmpdir(), 'flow-team-core-'));
  home = mkdtempSync(join(tmpdir(), 'flow-team-desktop-'));
  mkdirSync(join(serverHome, 'state'), { mode: 0o700 });
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  pulls = 0;
  logged.length = 0;
  store = openTeamStore(join(serverHome, 'state', 'team.db'), { migrationsFolder: join(migrations, 'team') });
  const user = { id: store.userId('Анна'), name: 'Анна' };
  const enrolled = store.enroll(store.issueCode(user, 24), 'Анна MacBook')!;
  token = enrolled.token;
  const document = graph();
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId: 'wf-approval', deviceId: enrolled.device.id, owner: user.id });
  const logger = { log() {} };
  // n8n keeps every execution waiting and the resume waits until the core reaches it.
  inbox = serverInbox({ store, sealer: seal, origin, logger, transport: async () => new Response(null, { status: 503 }),
    execution: async () => 'waiting' });
  server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port: 0 }, tls: null, enrollmentHours: 24,
    n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger, version: '0.1.0', inbox,
    publications: publications({ store, home: serverHome, engine: {
      async install() { throw new Error('unused'); }, async active() { return true; }, async activate() {}, async clear() {} } }) });
});
afterEach(async () => {
  db?.close();
  db = undefined;
  await server.close();
  store.close();
  rmSync(serverHome, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it('shows a card created while the desktop was closed exactly once, also after a restart', async () => {
  const created = card();
  let { service, seen } = await desktop();
  service.start();
  await until(() => seen.length === 1);
  expect(seen[0]).toEqual(created);
  await until(() => pulls >= 3);
  service.close();
  db!.close();

  ({ service, seen } = await desktop());
  pulls = 0;
  service.start();
  await until(() => pulls >= 3);
  expect(seen).toEqual([]);
  expect(await service.list()).toEqual([created]);
  expect(db!.teamCards.cursor(store.server)).toBe(created.sequence);

  // A card created while the desktop is open arrives through the waiting request, once.
  const second = card();
  await until(() => seen.length === 1);
  expect(seen).toEqual([second]);
  service.close();
});

it('sends one decision, refuses stale, repeated and forged ones and keeps the server copy', async () => {
  const first = card();
  const second = card();
  const { service, seen } = await desktop();
  service.start();
  await until(() => seen.length === 2);

  expect(await service.decide(decision(first, { version: 2 }))).toEqual({ ok: false, reason: 'stale' });
  expect(await service.decide(decision(first, { digest: 'f'.repeat(64) }))).toEqual({ ok: false, reason: 'stale' });
  expect(await service.decide({ ...decision(first), server: randomUUID() })).toEqual({ ok: false, reason: 'unknown' });
  expect(await service.decide(decision(first, { id: randomUUID() }))).toEqual({ ok: false, reason: 'unknown' });
  // A forged request that skips the local check is refused by the core too.
  expect(await transport.decide(decision(first, { digest: 'f'.repeat(64) }))).toEqual({ failure: 'stale' });

  const approved = await service.decide(decision(first));
  expect(approved).toMatchObject({ ok: true, item: { id: first.id, status: 'approved', version: 2 } });
  expect(await service.decide(decision(first))).toEqual({ ok: false, reason: 'stale' });
  expect(await transport.decide(decision(first))).toEqual({ failure: 'stale' });
  expect(store.inbox.get(first.id)).toMatchObject({ status: 'approved', version: 2 });

  // Another device of the same person decided first: the desktop copy is behind, the core refuses.
  const elsewhere = store.inbox.decide({ ...decision(second, { decision: 'reject' }).decision, user: store.userId('Анна'), device: randomUUID(), startedAfter: 0 });
  expect(elsewhere.ok).toBe(true);
  expect(await service.decide(decision(second))).toEqual({ ok: false, reason: 'stale' });
  inbox.changed();
  await until(() => seen.some(item => item.id === second.id && item.status === 'rejected'));
  expect(store.inbox.get(second.id)).toMatchObject({ status: 'rejected' });

  // Each change is shown once: the approved copy from the answer is not repeated by the next page.
  await until(() => pulls >= 6);
  expect(seen.map(item => [item.id, item.status])).toEqual([
    [first.id, 'pending'], [second.id, 'pending'], [first.id, 'approved'], [second.id, 'rejected'],
  ]);
  expect(logged).toContain('team.inbox.decision.failed');
  service.close();
});
