import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgentHost, replayThreads, startAgentServer, type AgentServer } from '@flow/agent-host';
import { graphDigest } from '@flow/config';
import { openTeamStore, type TeamStore } from '@flow/db';
import type { WorkflowEngine } from '@flow/engine';
import { connectSteps, teamProtocolVersion, workflowDocument, type GraphNode, type TeamInboxItem, type TeamInboxPage } from '@flow/shared';
import {
  agentPool, publications, sealer, startNodeBridge, startTeamServer, teamInbox, teamRuns, type TeamInboxService, type TeamServer,
} from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../agent-host/fixtures/replay.json'), 'utf8')) as { turns: { duration?: number }[] };
for (const turn of fixture.turns) turn.duration = 100;
const report = 'Тестовые ошибки сгруппированы: две повторяют сбой оплаты, одна связана с таймаутом корзины.';
const origin = 'http://n8n-main:5678';
const engineId = 'wf-approval';
const hook = 'flow-graph-' + randomUUID();
const nodeToken = 'n'.repeat(48);
const hostToken = 'h'.repeat(48);
const signature = (id: string) => origin + '/webhook-waiting/' + id + '?signature=' + 'e'.repeat(64);

let root: string;
let store: TeamStore;
let host: AgentServer;
let bridge: Awaited<ReturnType<typeof startNodeBridge>>;
let server: TeamServer;
let inbox: TeamInboxService;
let resumes: { url: string; body: unknown }[];
let n8nDown: boolean;
/** What n8n reports for execution 41 to the inbox; 'down' when the API does not answer. */
let state: string;
let owner: string;
let stranger: string;
const events: string[] = [];

function graph() {
  const nodes: GraphNode[] = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
const api = {
  async request(method: string, path: string) {
    if (method === 'GET' && path === 'workflows/' + engineId)
      return { id: engineId, active: true, nodes: [{ type: 'n8n-nodes-base.webhook', parameters: { path: hook } }] };
    if (method === 'GET' && path === 'executions/41') return { id: 41, workflowId: engineId, status: 'running' };
    throw new Error('n8n 404');
  },
};
// n8n: the run's webhook answers execution 41; the waiting webhook takes the resume.
const transport: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url === origin + '/webhook/' + hook) return Response.json({ executionId: '41' });
  if (url.startsWith(origin + '/webhook-waiting/')) {
    if (n8nDown) return new Response(null, { status: 503 });
    resumes.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ resumed: true });
  }
  throw new Error('Unexpected address');
};
const engine: WorkflowEngine = {
  async install() { throw new Error('unused'); }, async active() { return true; }, async activate() {}, async clear() {},
};
function step(body: Record<string, unknown>) {
  return fetch('http://127.0.0.1:' + bridge.port + '/v1/step', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-node': nodeToken }, body: JSON.stringify(body) });
}
function call(path: string, token: string, body?: unknown) {
  return fetch('http://127.0.0.1:' + server.port + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
}
function enroll(name: string) {
  const user = { id: store.userId(name), name };
  return { user, ...store.enroll(store.issueCode(user, 24), name + ' MacBook')! };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-inbox-'));
  mkdirSync(join(root, 'state'), { mode: 0o700 });
  store = openTeamStore(join(root, 'state', 'team.db'), { migrationsFolder: migrations });
  resumes = [];
  n8nDown = false;
  state = 'waiting';
  events.length = 0;
  const anna = enroll('Анна');
  owner = anna.token;
  stranger = enroll('Борис').token;
  const document = graph();
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId, deviceId: anna.device.id, owner: anna.user.id });
  const logger = { log: (_level: string, event: string) => { events.push(event); } };
  const agents = createAgentHost({ hostId: 'stand-agent', slots: 1, computerUse: false, platform: 'linux', codexVersion: '0.179.0',
    mode: 'replay', leaseMs: 60_000, runner: replayThreads({ home: root, cwd: root, version: '0.179.0', fixture }), logger });
  host = await startAgentServer({ host: agents, token: hostToken, listen: { host: '127.0.0.1', port: 0 }, logger });
  const seal = sealer('s'.repeat(48));
  inbox = teamInbox({ store, sealer: seal, origin, logger, transport, execution: async id => {
    if (state === 'down') throw new Error('n8n down');
    // A slow n8n: the answer comes after the desktop has given up.
    if (state === 'slow') { await new Promise(resolve => setTimeout(resolve, 300)); return 'waiting'; }
    return id === '41' && state !== 'gone' ? state : undefined;
  } });
  const runs = teamRuns({ store, api, origin, logger, inbox, sealer: seal, transport,
    agents: agentPool([{ id: 'stand-agent', origin: 'http://127.0.0.1:' + host.port, token: hostToken }], logger, { retryMs: 50 }) });
  bridge = await startNodeBridge({ port: 0, host: '127.0.0.1', token: nodeToken, runs, logger });
  server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port: 0 }, tls: null, enrollmentHours: 24,
    n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger, version: '0.1.0', inbox,
    publications: publications({ store, engine, home: root }) });
});
afterEach(async () => {
  await server.close();
  await bridge.close();
  await host.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

it('stops the run on a team card, accepts one owner decision and resumes the execution once', async () => {
  const runs = teamRuns({ store, api, origin, logger: { log() {} }, transport, agents: agentPool([], { log() {} }) });
  const run = await runs.dispatch('stand-approval');
  const base = { runId: run.runId, executionId: run.executionId };
  // The approval needs the agent step before it.
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(409);
  expect((await step({ ...base, kind: 'agent', nodeId: 'summary' })).status).toBe(200);
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('42') })).status).toBe(409);
  expect((await step({ ...base, kind: 'approval', resumeUrl: 'http://127.0.0.1:5678/webhook-waiting/41?signature=' + 'e'.repeat(64) })).status).toBe(409);
  // The desktop is closed while the card appears; it opens later and asks from its cursor.
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(200);
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(409);
  expect(readFileSync(join(root, 'state', 'team.db')).toString('latin1')).not.toContain('signature=');

  const first = await (await call('/v1/inbox?after=0', owner)).json() as TeamInboxPage;
  expect(first.items).toHaveLength(1);
  const card = first.items[0]!;
  expect(card).toMatchObject({ runId: run.runId, status: 'pending', version: 1, location: 'team', server: store.server,
    title: 'Одобрение на стенде', content: { kind: 'report', workflow: 'stand-approval', step: 'Сводка агента', report } });
  expect(await (await call('/v1/inbox?after=' + first.next, owner)).json()).toEqual({ items: [], next: first.next, more: false });
  expect(await (await call('/v1/inbox?after=0', stranger)).json()).toEqual({ items: [], next: 0, more: false });
  expect((await call('/v1/inbox?after=0&wait=60', owner)).status).toBe(400);
  expect((await call('/v1/inbox?after=0', 'flt_' + 'x'.repeat(43))).status).toBe(401);

  // The decision step has nothing to read before a decision.
  expect((await step({ ...base, kind: 'decision' })).status).toBe(409);
  const decision = (patch: Record<string, unknown> = {}) => ({ server: store.server,
    decision: { id: card.id, version: card.version, digest: card.digest, decision: 'approve', ...patch } });
  expect((await call('/v1/inbox/decisions', stranger, decision())).status).toBe(404);
  expect((await call('/v1/inbox/decisions', owner, decision({ digest: 'f'.repeat(64) }))).status).toBe(409);
  expect((await call('/v1/inbox/decisions', owner, decision({ version: 2 }))).status).toBe(409);
  expect((await call('/v1/inbox/decisions', owner, { ...decision(), server: randomUUID() })).status).toBe(409);
  expect((await call('/v1/inbox/decisions', owner, decision({ decision: 'return', patch: 'Ещё раз' }))).status).toBe(400);

  // n8n is down at the moment of the decision: the decision holds, the resume waits.
  n8nDown = true;
  const waiting = call('/v1/inbox?after=' + first.next + '&wait=10', owner);
  await new Promise(resolve => setTimeout(resolve, 100));
  const decided = await call('/v1/inbox/decisions', owner, decision());
  expect(decided.status).toBe(200);
  const answer = await decided.json() as TeamInboxItem;
  expect(answer).toMatchObject({ id: card.id, status: 'approved', version: 2 });
  expect((await (await waiting).json() as TeamInboxPage).items).toEqual([answer]);
  expect((await call('/v1/inbox/decisions', owner, decision())).status).toBe(409);
  expect((await call('/v1/inbox/decisions', owner, decision({ decision: 'reject' }))).status).toBe(409);
  await inbox.resume();
  expect(resumes).toEqual([]);
  expect(store.inbox.get(card.id)?.status).toBe('approved');

  n8nDown = false;
  await inbox.resume();
  expect(resumes).toEqual([{ url: signature('41'), body: { runId: run.runId } }]);
  await inbox.resume();
  expect(resumes).toHaveLength(1);
  const outcome = await step({ ...base, kind: 'decision' });
  expect(await outcome.json()).toEqual({ runId: run.runId, outcome: 'approved' });
  expect((await step({ ...base, kind: 'decision' })).status).toBe(409);
  expect(events).toEqual(expect.arrayContaining(['team.inbox.created', 'team.inbox.refused', 'team.inbox.decided',
    'team.inbox.resume.failed', 'team.inbox.resumed', 'team.run.decision']));
});

it('ends the run on a rejection', async () => {
  const runs = teamRuns({ store, api, origin, logger: { log() {} }, transport, agents: agentPool([], { log() {} }) });
  const run = await runs.dispatch('stand-approval');
  const base = { runId: run.runId, executionId: run.executionId };
  expect((await step({ ...base, kind: 'agent', nodeId: 'summary' })).status).toBe(200);
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(200);
  const [card] = (await (await call('/v1/inbox?after=0', owner)).json() as TeamInboxPage).items;
  expect((await call('/v1/inbox/decisions', owner, { server: store.server,
    decision: { id: card!.id, version: 1, digest: card!.digest, decision: 'reject' } })).status).toBe(200);
  await inbox.resume();
  expect(await (await step({ ...base, kind: 'decision' })).json()).toEqual({ runId: run.runId, outcome: 'rejected' });
  expect(teamProtocolVersion).toBe(1);
});

it('expires a card whose execution can no longer continue and asks again while n8n is unreachable', async () => {
  const runs = teamRuns({ store, api, origin, logger: { log() {} }, transport, agents: agentPool([], { log() {} }) });
  const start = async () => {
    const run = await runs.dispatch('stand-approval');
    const base = { runId: run.runId, executionId: run.executionId };
    expect((await step({ ...base, kind: 'agent', nodeId: 'summary' })).status).toBe(200);
    expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(200);
    const page = await (await call('/v1/inbox?after=' + store.inbox.head(), owner)).json() as TeamInboxPage;
    expect(page.items).toEqual([]);
    return { base, card: store.inbox.forStep(run.runId, 'approval-1')! };
  };
  const decide = (card: TeamInboxItem) => call('/v1/inbox/decisions', owner, { server: store.server,
    decision: { id: card.id, version: card.version, digest: card.digest, decision: 'approve' } });

  // n8n does not answer: the decision is not taken, the card stays as it was.
  const first = await start();
  state = 'down';
  expect((await decide(first.card)).status).toBe(503);
  state = 'running';
  expect((await decide(first.card)).status).toBe(503);
  // The execution ended before anyone decided: the card expires and the decision is refused.
  state = 'error';
  expect((await decide(first.card)).status).toBe(409);
  const expired = store.inbox.get(first.card.id)!;
  expect(expired).toMatchObject({ status: 'expired', version: 2 });
  expect(expired.sequence).toBeGreaterThan(first.card.sequence);
  expect((await step({ ...first.base, kind: 'decision' })).status).toBe(409);

  // Approved, then the execution is gone from n8n: the resume gives up at once.
  state = 'waiting';
  n8nDown = true;
  const second = await start();
  expect((await decide(second.card)).status).toBe(200);
  state = 'gone';
  await inbox.resume();
  expect(store.inbox.get(second.card.id)).toMatchObject({ status: 'expired', version: 3 });
  expect(store.inbox.unresumed()).toEqual([]);
  expect(events).toContain('team.inbox.expired');
  expect(resumes).toEqual([]);
});

it('stores no decision for a desktop that gave up while n8n was asked (S5-13)', async () => {
  const runs = teamRuns({ store, api, origin, logger: { log() {} }, transport, agents: agentPool([], { log() {} }) });
  const run = await runs.dispatch('stand-approval');
  const base = { runId: run.runId, executionId: run.executionId };
  expect((await step({ ...base, kind: 'agent', nodeId: 'summary' })).status).toBe(200);
  expect((await step({ ...base, kind: 'approval', resumeUrl: signature('41') })).status).toBe(200);
  const card = store.inbox.forStep(run.runId, 'approval-1')!;
  const body = JSON.stringify({ server: store.server, decision: { id: card.id, version: card.version, digest: card.digest, decision: 'approve' } });
  const decide = (signal?: AbortSignal) => fetch('http://127.0.0.1:' + server.port + '/v1/inbox/decisions', { method: 'POST', signal, body,
    headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json' } });
  state = 'slow';
  await expect(decide(AbortSignal.timeout(50))).rejects.toThrow();
  await expect.poll(() => events.includes('team.inbox.left')).toBe(true);
  expect(store.inbox.get(card.id)).toMatchObject({ status: 'pending', version: 1 });
  expect(store.inbox.unresumed()).toEqual([]);
  // Sent again, the decision is taken once.
  expect((await decide()).status).toBe(200);
  expect(store.inbox.get(card.id)).toMatchObject({ status: 'approved', version: 2 });
  expect((await decide()).status).toBe(409);
});

it('opens a sealed resume address only for its own run and with a full tag', () => {
  const seal = sealer('k'.repeat(48));
  const sealed = seal.seal(signature('41'), 'run-a');
  expect(seal.open(sealed, 'run-a')).toBe(signature('41'));
  expect(() => seal.open(sealed, 'run-b')).toThrow();
  const [version, iv, tag, body] = sealed.split('.');
  const short = [version, iv, Buffer.from(tag!, 'base64url').subarray(0, 4).toString('base64url'), body].join('.');
  expect(() => seal.open(short, 'run-a')).toThrow('Invalid sealed value');
  expect(() => sealer('k'.repeat(48)).open(sealed, 'run-a')).not.toThrow();
  expect(() => sealer('x'.repeat(48)).open(sealed, 'run-a')).toThrow();
});
