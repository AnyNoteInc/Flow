import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { graphDigest } from '@flow/config';
import { openTeamStore } from '@flow/db';
import { connectSteps, workflowDocument } from '@flow/shared';
import { publications, sealer, startTeamServer, teamInbox, teamOverviews } from '@flow/team-server';

// A team core on 127.0.0.1 for desktop tests (S5-09, S5-10): TLS with a fresh self-signed
// certificate and no n8n; cards, runs and slots are written into its store directly.
const migrations = join(import.meta.dirname, '../../../../packages/db/migrations/team');
const origin = 'http://n8n-main:5678';
const seal = sealer('s'.repeat(48));

export function certificate() {
  // Through cat: on Linux Node gives a child sockets, and those cannot be opened as /dev/stdout.
  const pem = execFileSync('sh', ['-c', 'openssl "$@" | cat', 'sh', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const block = kind => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))[0];
  return { key: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}
export function graph() {
  const nodes = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
// A team core on 127.0.0.1 with a fresh self-signed certificate; n8n is not needed for a card and a decision.
// `execution` stands for n8n's answer about a run (S5-13: it may throw, as an n8n that is out).
export async function teamCore(folder, { agents, execution = async () => 'waiting', logger = { log() {} } } = {}) {
  await mkdir(join(folder, 'state'), { mode: 0o700 });
  const tls = certificate();
  await writeFile(join(folder, 'team.crt'), tls.cert);
  await writeFile(join(folder, 'team.key'), tls.key, { mode: 0o600 });
  const store = openTeamStore(join(folder, 'state', 'team.db'), { migrationsFolder: migrations });
  const inbox = teamInbox({ store, sealer: seal, origin, logger, transport: async () => new Response(null, { status: 503 }), execution });
  const core = { store, inbox, cert: tls.cert };
  const start = async port => {
    core.server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port },
      tls: { cert: join(folder, 'team.crt'), key: join(folder, 'team.key') }, enrollmentHours: 24,
      n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger, version: '0.1.0', inbox,
      overview: teamOverviews({ store, engine: { workers: 1, concurrency: 2 }, agents }),
      publications: publications({ store, home: folder, engine: {
        install: async input => ({ id: 'n' + input.revision, path: 'p', name: input.graph.id }),
        active: async () => true, activate: async () => {}, clear: async () => {} } }) });
  };
  await start(0);
  core.address = 'https://127.0.0.1:' + core.server.port + '/';
  /** The server process comes back on the same address with the same database (S5-13). */
  core.restart = () => start(core.server.port);
  return core;
}
/** The approved copy of the stand workflow, published by the first enrolled device's user. */
export function publish(core) {
  const { store } = core;
  if (store.publication('stand-approval')) return;
  const document = graph();
  const [device] = store.devices();
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId: 'wf-approval', deviceId: device.id, owner: store.userId('Анна') });
}
/** A run of that copy bound to an execution, as the core's dispatcher leaves it. */
export function run(core, execution = '41') {
  publish(core);
  const runId = randomUUID();
  core.store.addRun({ runId, workflowId: 'stand-approval', revision: 1, engineId: 'wf-approval' });
  core.store.bindRun(runId, execution);
  return runId;
}
export function card(core) {
  const { store } = core;
  const runId = run(core);
  const created = store.inbox.create({ runId, nodeId: 'approval-1', title: 'Одобрение на стенде',
    content: { kind: 'report', workflow: 'stand-approval', step: 'Сводка агента', report: 'Две ошибки повторяют сбой оплаты.' },
    resumeCipher: seal.seal(origin + '/webhook-waiting/41?signature=' + 'e'.repeat(64), runId) });
  core.inbox.changed();
  return created;
}
