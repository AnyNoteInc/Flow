import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { graphDigest } from '@flow/config';
import { openStorage, openTeamStore, type Storage, type TeamStore } from '@flow/db';
import { teamRequest } from '@flow/integrations';
import { createRedactor } from '@flow/logging';
import { connectSteps, workflowDocument, type DeploymentView, type GraphNode } from '@flow/shared';
import { publications, sealer, startTeamServer, teamInbox as serverInbox, teamOverviews, type RelayClient, type TeamInboxService,
  type TeamServer } from '@flow/team-server';
import { memoryVault } from './secrets';
import { relaySource } from './relay-source';
import { teamMode, type TeamMode } from './team-mode';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations');
const origin = 'http://n8n-main:5678';
let serverHome: string;
let home: string;
let store: TeamStore;
let server: TeamServer;
let inbox: TeamInboxService;
let db: Storage;
let mode: TeamMode;
let cert: string;
let address: string;
const views: DeploymentView[] = [];
let cardEvents = 0;
let reachable = 0;
let runEvents = 0;
const vault = memoryVault(['team-device'], createRedactor());
const quick = (_ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 20);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

function certificate() {
  // Through cat: on Linux Node gives a child sockets, and those cannot be opened as /dev/stdout.
  const pem = execFileSync('sh', ['-c', 'openssl "$@" | cat', 'sh', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const block = (kind: string) => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))![0];
  return { key: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}
function graph() {
  const nodes: GraphNode[] = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}
function startCore(port: number, relay?: RelayClient) {
  return startTeamServer({ relay, config: { listen: { host: '127.0.0.1', port },
    tls: { cert: join(serverHome, 'team.crt'), key: join(serverHome, 'team.key') }, enrollmentHours: 24,
    n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger: { log() {} }, version: '0.1.0', inbox,
    overview: teamOverviews({ store, engine: { workers: 1, concurrency: 2 } }),
    publications: publications({ store, home: serverHome, engine: {
      install: async input => ({ id: 'n' + input.revision, path: 'p', name: input.graph.id }),
      active: async () => true, activate: async () => {}, clear: async () => {} } }) });
}
const code = (name: string) => store.issueCode({ id: store.userId(name), name }, 24);

beforeEach(async () => {
  serverHome = mkdtempSync(join(tmpdir(), 'flow-team-core-'));
  home = mkdtempSync(join(tmpdir(), 'flow-team-mode-'));
  mkdirSync(join(serverHome, 'state'), { mode: 0o700 });
  for (const name of ['backups', 'state']) mkdirSync(join(home, name));
  const tls = certificate();
  cert = tls.cert;
  writeFileSync(join(serverHome, 'team.crt'), tls.cert);
  writeFileSync(join(serverHome, 'team.key'), tls.key, { mode: 0o600 });
  store = openTeamStore(join(serverHome, 'state', 'team.db'), { migrationsFolder: join(migrations, 'team') });
  const logger = { log() {} };
  inbox = serverInbox({ store, sealer: sealer('s'.repeat(48)), origin, logger, transport: async () => new Response(null, { status: 503 }),
    execution: async () => 'waiting' });
  server = await startCore(0);
  address = 'https://127.0.0.1:' + server.port + '/';
  db = await openStorage(home, { mode: 'replay', migrationsFolder: migrations });
  views.length = 0;
  cardEvents = 0;
  reachable = 0;
  runEvents = 0;
  mode = teamMode({ db, vault, home, transport: request => teamRequest(request), logs: { log() {} }, wait: quick,
    device: { name: 'MacBook', platform: 'darwin', version: '0.5.0' },
    changed: view => views.push(view), cards: () => { cardEvents++; }, reachable: () => { reachable++; }, runs: () => { runEvents++; } });
});
afterEach(async () => {
  mode.close();
  db.close();
  await server.close();
  store.close();
  rmSync(serverHome, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it('enrolls with a code over trusted TLS, keeps the token in the keychain and follows the server', async () => {
  expect(mode.view()).toMatchObject({ mode: 'solo', enrolled: false, status: { state: 'solo' }, problem: null });
  expect(() => mode.setMode('team')).toThrow('Not enrolled');
  // Without the stand authority the certificate is not trusted; the code is not spent.
  const first = code('Анна');
  expect(await mode.enroll({ server: address, code: first })).toMatchObject({ enrolled: false, problem: 'untrusted' });
  writeFileSync(join(home, 'state', 'team-ca.pem'), cert);
  expect(await mode.enroll({ server: address, code: 'ABCD-EFGH-JKMN-PQRS' })).toMatchObject({ enrolled: false, problem: 'code' });
  const enrolled = await mode.enroll({ server: address, code: first });
  expect(enrolled).toMatchObject({ mode: 'solo', server: address, enrolled: true, problem: null, status: { state: 'solo' } });
  expect(JSON.stringify(enrolled)).not.toContain('flt_');
  expect(db.team.get().device).toMatchObject({ server: store.server, credential: '${secret:team-device}' });
  for (const file of readdirSync(home, { recursive: true }) as string[]) {
    if (statSync(join(home, file)).isFile()) expect(readFileSync(join(home, file)).toString('latin1')).not.toMatch(/flt_[A-Za-z0-9_-]{43}/);
  }

  mode.start();
  mode.setMode('team');
  await until(() => mode.view().status.state === 'online');
  expect(mode.view().status).toMatchObject({ server: address, user: { name: 'Анна' }, version: '0.1.0' });
  expect(reachable).toBeGreaterThan(0);

  // A card made on the server arrives through the cursor; the decision goes back to the core.
  const document = graph();
  const device = store.devices().find(item => item.id === db.team.get().device!.id)!;
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId: 'wf-approval', deviceId: device.id, owner: store.userId('Анна') });
  const runId = randomUUID();
  store.addRun({ runId, workflowId: 'stand-approval', revision: 1, engineId: 'wf-approval' });
  store.bindRun(runId, '41');
  const created = store.inbox.create({ runId, nodeId: 'approval-1', title: 'Одобрение на стенде',
    content: { kind: 'report', workflow: 'stand-approval', step: 'Сводка агента', report: 'Две ошибки повторяют сбой оплаты.' },
    resumeCipher: sealer('s'.repeat(48)).seal(origin + '/webhook-waiting/41?signature=' + 'e'.repeat(64), runId) });
  inbox.changed();
  await until(() => mode.cards().length === 1);
  expect(cardEvents).toBeGreaterThan(0);
  const [card] = mode.cards();
  expect(card).toMatchObject({ id: created.id, status: 'pending', location: 'team' });
  const decided = await mode.decide({ server: store.server, decision: { id: card!.id, version: 1, digest: card!.digest, decision: 'approve' } });
  expect(decided).toMatchObject({ ok: true, item: { status: 'approved', version: 2 } });
  expect(store.inbox.get(created.id)?.status).toBe('approved');

  // The server's runs and slots (S5-10): the run of this user's workflow, with its card while it waits.
  store.setPhase(runId, 'waiting');
  await until(() => mode.overview()?.runs[0]?.phase === 'waiting');
  expect(mode.overview()).toMatchObject({ server: store.server, engine: { workers: 1, slots: { busy: 0, total: 2 } }, agents: null,
    runs: [{ id: runId, name: 'Одобрение на стенде', phase: 'waiting' }], totals: { waiting: 1 } });
  expect(mode.view().status.engine).toEqual({ workers: 1, slots: { busy: 0, total: 2 } });
  expect(runEvents).toBeGreaterThan(0);

  // The S5-06 publisher reaches the same core with the same token.
  const publisher = mode.publisher()!;
  expect(await publisher.current('stand-approval')).toEqual({ version: { revision: 1, digest: graphDigest(document) }, status: 'active' });
  expect(await publisher.current('unknown-flow')).toBeNull();

  // The administrator revokes the device: the desktop sees it on the next check.
  store.revoke(device.id);
  mode.restart();
  await until(() => mode.view().status.state === 'unauthorized');
  expect(mode.overview()).toBeNull();
  expect(mode.publisher()).toBeDefined();
  await expect(mode.publisher()!.current('stand-approval')).rejects.toThrow();

  const forgotten = await mode.forget();
  expect(forgotten).toMatchObject({ mode: 'solo', server: address, enrolled: false, status: { state: 'solo' } });
  expect(mode.publisher()).toBeUndefined();
  await expect(vault.resolve('${secret:team-device}', new Set(['team-device']))).rejects.toThrow();
  expect(views.every(view => !JSON.stringify(view).includes('flt_'))).toBe(true);
}, 60_000);

it('shows an unreachable server and keeps the choice across a restart', async () => {
  writeFileSync(join(home, 'state', 'team-ca.pem'), cert);
  await mode.enroll({ server: address, code: code('Борис') });
  mode.setMode('team');
  mode.start();
  await until(() => mode.view().status.state === 'online');
  await server.close();
  mode.restart();
  await until(() => mode.view().status.state === 'unreachable');
  expect(mode.view()).toMatchObject({ mode: 'team', server: address, enrolled: true });
  mode.close();
  db.close();
  db = await openStorage(home, { mode: 'replay', migrationsFolder: migrations });
  const again = teamMode({ db, vault, home, transport: request => teamRequest(request), logs: { log() {} }, wait: quick,
    device: { name: 'MacBook', platform: 'darwin', version: '0.5.0' }, changed: () => {}, cards: () => {} });
  expect(again.view()).toMatchObject({ mode: 'team', server: address, enrolled: true });
  again.close();
  server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port: 0 }, tls: null, enrollmentHours: 24,
    n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger: { log() {} }, version: '0.1.0',
    publications: publications({ store, home: serverHome, engine: {
      install: async () => { throw new Error('unused'); }, active: async () => true, activate: async () => {}, clear: async () => {} } }) });
}, 60_000);

it('sees the server again soon after a restart, without waiting out the online interval (S5-13)', async () => {
  // Only the online interval (60 s) never ends by itself here: the monitor must be woken.
  const slow = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const timer = ms >= 60_000 ? undefined : setTimeout(resolve, 20);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  mode.close();
  mode = teamMode({ db, vault, home, transport: request => teamRequest(request), logs: { log() {} }, wait: slow,
    device: { name: 'MacBook', platform: 'darwin', version: '0.5.0' }, changed: () => {}, cards: () => {} });
  writeFileSync(join(home, 'state', 'team-ca.pem'), cert);
  await mode.enroll({ server: address, code: code('Анна') });
  mode.setMode('team');
  mode.start();
  await until(() => mode.view().status.state === 'online');
  const { port } = server;
  await server.close();
  await until(() => mode.view().status.state === 'unreachable');
  server = await startCore(port);
  await until(() => mode.view().status.state === 'online');
}, 60_000);

it('refuses a non-loopback server and never sends a token read before the device changed', async () => {
  const requests: unknown[] = [];
  let release: ((value: string) => void) | undefined;
  const slowVault = {
    put: async () => '${secret:team-device}',
    resolve: () => new Promise<string>(resolve => { release = resolve; }),
    remove: async () => true,
  };
  const other = teamMode({ db, vault: slowVault, home, logs: { log() {} }, wait: quick,
    transport: async request => { requests.push(request); return undefined; },
    device: { name: 'MacBook', platform: 'darwin', version: '0.5.0' }, changed: () => {}, cards: () => {} });
  expect(await other.enroll({ server: 'https://team.example/', code: 'ABCD-EFGH-JKMN-PQRS' })).toMatchObject({ problem: 'unreachable' });
  expect(requests).toHaveLength(0);

  db.team.set({ mode: 'team', server: address, device: { id: randomUUID(), server: randomUUID(), credential: '${secret:team-device}' } }, 'team.enrolled');
  other.start();
  await until(() => release !== undefined);
  await other.forget();
  release!('flt_' + 'o'.repeat(43));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(requests.filter(request => JSON.stringify(request).includes('flt_'))).toHaveLength(0);
  other.close();
}, 60_000);

it('pulls relay events for personal workflows through the team core only when asked to (S5-15)', async () => {
  const asked: string[] = [];
  const sentry = { source: 'sentry' as const, eventType: 'issue.created', externalId: '7', fingerprint: 'f'.repeat(64), key: 'k7',
    project: 'billing', title: 'Ошибка оплаты', time: new Date().toISOString() };
  let served = false;
  const relay: RelayClient = {
    async pull(consumer, after) {
      asked.push(consumer + ' pull ' + after);
      if (served) { await new Promise(resolve => setTimeout(resolve, 20)); return { status: 200, page: { events: [], next: 1, more: false } }; }
      served = true;
      return { status: 200, page: { events: [{ sequence: 1, id: randomUUID(), receivedAt: new Date().toISOString(), event: sentry }], next: 1, more: false } };
    },
    async ack(consumer, through) { asked.push(consumer + ' ack ' + through); return { status: 200 }; },
  };
  await server.close();
  server = await startCore(0, relay);
  address = 'https://127.0.0.1:' + server.port + '/';
  writeFileSync(join(home, 'state', 'team-ca.pem'), cert);
  await mode.enroll({ server: address, code: code('Анна') });
  expect(mode.relayFeed()).toBeUndefined();
  expect(() => mode.setRelayEvents(true)).not.toThrow();
  // Only team mode pulls: in Solo the setting is kept but idle.
  expect(mode.relayFeed()).toBeUndefined();
  mode.setMode('team');
  expect(mode.view().relayEvents).toBe(true);
  const accepted: string[] = [];
  const source = relaySource({ feed: async () => mode.relayFeed(), validate: () => undefined, accept: event => { accepted.push(event.key); },
    logs: { log() {} }, status: () => {}, wait: quick });
  source.start();
  await until(() => asked.some(item => item.endsWith('ack 1')));
  source.close();
  const device = db.team.get().device!.id;
  expect(accepted).toEqual(['k7']);
  expect(asked.slice(0, 2)).toEqual(['device-' + device + ' pull 0', 'device-' + device + ' ack 1']);
  expect(mode.setRelayEvents(false).relayEvents).toBe(false);
  expect(mode.relayFeed()).toBeUndefined();
  // A forgotten device keeps no subscription.
  mode.setRelayEvents(true);
  await mode.forget();
  expect(db.team.get().relayEvents).toBeUndefined();
  expect(() => mode.setRelayEvents(true)).toThrow('Not enrolled');
}, 30_000);
