#!/usr/bin/env node
// Local team-mode stand (S5-03…S5-15): `pnpm stand up | check | enroll <name> | team <command> | turbo <args> | failures | accept | hook | egress | down [--vm]`.
// Runs in its own colima profile on 127.0.0.1 with test data only. Images come from
// versions.json. Secrets are generated here, kept in memory and written only into
// the vault's tmpfs volume, so every `up` starts a fresh stand.
// TODO(open-question-8): the real server replaces colima, the self-signed certificate and file secrets.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const profile = process.env.FLOW_STAND_PROFILE ?? 'flow-stand';
const context = 'colima-' + profile;
const ports = { relay: Number(process.env.FLOW_STAND_RELAY_PORT ?? 8787), team: Number(process.env.FLOW_STAND_TEAM_PORT ?? 8788),
  cache: Number(process.env.FLOW_STAND_CACHE_PORT ?? 8786) };
const versions = JSON.parse(readFileSync(join(root, 'versions.json'), 'utf8'));
const env = {
  ...process.env, DOCKER_CONTEXT: context,
  FLOW_N8N_IMAGE: versions.images.n8n, FLOW_REDIS_IMAGE: versions.images.redis,
  FLOW_POSTGRES_IMAGE: versions.images.postgres, FLOW_NODE_IMAGE: versions.images.node,
  FLOW_STAND_RELAY_PORT: String(ports.relay), FLOW_STAND_TEAM_PORT: String(ports.team), FLOW_STAND_CACHE_PORT: String(ports.cache), FLOW_CODEX_VERSION: versions.codex,
};
// The uids the images run as: n8n is node (1000), the alpine postgres and redis images use 70 and 999.
// turbo-client owns the developers' signature key, which no service reads.
const uids = { n8n: 1000, postgres: 70, redis: 999, relay: 10001, team: 10002, agent: 10003, cache: 10004, client: 10005 };
const base = ['vault', 'postgres', 'redis', 'n8n-setup', 'n8n-main', 'n8n-worker', 'relay', 'agent-host', 'turbo-cache'];

const say = message => console.log('· ' + message);
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: here, env, stdio: options.input ? ['pipe', 'inherit', 'inherit'] : 'inherit', ...options });
  if (result.status !== 0) throw new Error(command + ' ' + args[0] + ' failed');
  return result;
}
/** Runs a command with a secret on stdin and returns its stdout; neither appears in arguments. */
function piped(args, input) {
  const result = spawnSync('docker', args, { cwd: here, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  if (result.status !== 0) throw new Error('docker ' + args[0] + ' failed');
  return result.stdout;
}
const compose = (...args) => run('docker', ['compose', '-f', join(here, 'compose.yaml'), ...args]);
const output = (command, args) => execFileSync(command, args, { cwd: here, env, encoding: 'utf8' });

// colima keeps the profile settings here; an empty list would mean the whole home folder.
function mountsOnlyStand() {
  let config;
  try { config = readFileSync(join(homedir(), '.colima', profile, 'colima.yaml'), 'utf8'); } catch { return undefined; }
  const block = /^mounts:\n((?:[ \t]+.*\n)*)/m.exec(config)?.[1] ?? '';
  const locations = [...block.matchAll(/location:\s*(.+)/g)].map(match => match[1].trim());
  return locations.length === 1 && locations[0] === here && /writable:\s*false/.test(block);
}
function ensureVm() {
  if (mountsOnlyStand() === false)
    throw new Error(`профиль colima ${profile} видит не только stand/. Пересоздайте его: colima delete ${profile}`);
  const status = spawnSync('colima', ['status', profile], { stdio: 'ignore' });
  if (status.status === 0) return;
  say('Запускаю colima: профиль ' + profile);
  // Only stand/ is shared with the VM, read-only: compose binds come from there and the
  // build context is sent over the API. The home folder (~/.ssh, ~/.flow, ~/.codex) stays out.
  run('colima', ['start', profile, '--cpu', '4', '--memory', '6', '--disk', '30', '--runtime', 'docker', '--mount', here]);
}
const token = () => randomBytes(36).toString('base64url');
// S5-11: every value the stand generates or is handed (passwords, keys, tokens, codes) is kept
// here by name, and at the end of `up` searched for in logs, container settings and volumes.
const canaries = new Map();
function remember(name, value) {
  if (!value) return value;
  let key = name;
  // A repeated name keeps both values: none drops out of the check.
  for (let n = 2; canaries.has(key) && canaries.get(key) !== value; n++) key = name + ' #' + n;
  canaries.set(key, value);
  return value;
}
// A PEM key is searched for by its first base64 line, which survives any newline escaping.
const pemLine = pem => pem.split('\n').find(line => /^[A-Za-z0-9+/=]{40,}$/.test(line));
// The desktop trusts the OS store plus this file (S5-09): only the stand's public certificate,
// written into the development profile, or into FLOW_HOME when it is set.
// TODO(open-question-8): a company certificate authority replaces the file.
function trustInProfile(cert, name = 'team-ca.pem') {
  const home = process.env.FLOW_HOME ?? join(root, '.flow-dev', 'home');
  const state = join(home, 'state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const target = join(state, name);
  const temporary = target + '.' + process.pid + '.tmp';
  writeFileSync(temporary, cert, { mode: 0o644, flag: 'wx' });
  renameSync(temporary, target);
  return target;
}
function certificate(names = []) {
  const pem = output('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=' + ['IP:127.0.0.1', ...names.map(name => 'DNS:' + name)].join(','),
    // Not an authority: the desktop trusts this file, so it must not be able to sign other servers.
    '-addext', 'basicConstraints=critical,CA:FALSE', '-days', '7']);
  const block = kind => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))?.[0];
  const key = block('PRIVATE KEY');
  const cert = block('CERTIFICATE');
  if (!key || !cert) throw new Error('Certificate generation failed');
  return { key, cert };
}
// n8n reads only a bcrypt hash of the owner password; the pinned image hashes it from stdin.
function ownerHash(password) {
  const script = "const b = require(require.resolve('bcryptjs', { paths: ['/usr/local/lib/node_modules/n8n'] }));" +
    "let s = ''; process.stdin.on('data', d => s += d).on('end', () => process.stdout.write(b.hashSync(s, 10)));";
  const hash = piped(['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'node', versions.images.n8n, '-e', script], password);
  if (!/^\$2[aby]\$10\$[./A-Za-z0-9]{53}$/.test(hash)) throw new Error('Owner hash failed');
  return hash;
}
function secrets() {
  const db = token();
  const redis = token();
  const tls = certificate();
  // S5-14: the relay parses untrusted webhooks, so it holds its own key, not the team core's.
  // S5-15: the team core reaches it by its name on the internal relay-core network.
  const relayTls = certificate(['relay']);
  const cacheTls = certificate();
  const owner = token();
  // The node bridge token is shared by the n8n workers and the team core; the agent host
  // token by the team core and the agent machine. The state key seals resume addresses.
  const team = { 'node-bridge': token(), 'agent-host': token(), 'team-state-key': token() };
  // n8n gets its own Redis user limited to the BullMQ keys, without administrative commands.
  // The ACL file keeps only the password hash; the plain password is for the health check.
  const hash = createHash('sha256').update(redis).digest('hex');
  const acl = `user default off\nuser n8n on #${hash} ~bull:* ~n8n:* &* +@all -@dangerous +info +client|setname +client|getname\n`;
  const values = {
    postgres: { uid: uids.postgres, files: { 'admin-password': token(), 'n8n-password': db } },
    redis: { uid: uids.redis, files: { password: redis, 'users.acl': acl } },
    n8n: { uid: uids.n8n, files: { 'db-password': db, 'redis-password': redis, 'encryption-key': token(), 'owner-hash': ownerHash(owner) } },
    'n8n-worker': { uid: uids.n8n, files: { 'node-bridge': team['node-bridge'] } },
    'agent-host': { uid: uids.agent, files: { 'agent-host': team['agent-host'] } },
    relay: { uid: uids.relay, files: { 'relay-sentry': token(), 'relay-gitlab': token(), 'relay-jira': token(),
      'relay-core': token(), 'relay-tls.key': relayTls.key, 'relay-tls.crt': relayTls.cert } },
    // S5-12: the cache knows only its tokens. The signature key is the developers' secret: turbo
    // signs and checks artifacts with it, the cache never sees it.
    // Its own certificate: the cache parses uploads from every developer and must not be able to pose as the team core.
    'turbo-cache': { uid: uids.cache, files: { 'turbo-write': token(), 'turbo-read': token(), 'cache-tls.key': cacheTls.key, 'cache-tls.crt': cacheTls.cert } },
    'turbo-client': { uid: uids.client, files: { 'signature-key': randomBytes(32).toString('base64url') } },
  };
  // Hashes (owner-hash, users.acl) and the public certificate are not secrets.
  for (const [service, { files }] of Object.entries(values)) {
    for (const [name, value] of Object.entries(files)) {
      if (name === 'owner-hash' || name === 'users.acl' || name.endsWith('.crt')) continue;
      remember(service + '/' + name, name.endsWith('.key') ? pemLine(value) : value);
    }
  }
  remember('n8n owner password', owner);
  for (const [name, value] of Object.entries(team)) remember('team-server/' + name, value);
  return { values, ca: tls.cert, relayCa: relayTls.cert, cacheCa: cacheTls.cert, core: values.relay.files['relay-core'], owner, tls, team };
}

// The team core's n8n API key: the owner logs in inside n8n-main (no published port) and
// creates a key with the scopes Flow needs. The password goes in and the key comes out by pipe.
function n8nApiKey(owner) {
  const script = `
    const scopes = ['workflow:list', 'workflow:read', 'workflow:create', 'workflow:update', 'workflow:activate',
      'workflow:deactivate', 'execution:list', 'execution:read', 'execution:stop'];
    let password = '';
    process.stdin.on('data', d => password += d).on('end', async () => {
      const base = 'http://127.0.0.1:5678';
      const headers = { 'content-type': 'application/json', 'browser-id': crypto.randomUUID() };
      const login = await fetch(base + '/rest/login', { method: 'POST', headers,
        body: JSON.stringify({ emailOrLdapLoginId: 'owner@flow.invalid', password }) });
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
      if (!login.ok || !cookie) { console.error('n8n login ' + login.status); process.exit(1); }
      const created = await fetch(base + '/rest/api-keys', { method: 'POST', headers: { ...headers, cookie },
        body: JSON.stringify({ label: 'flow-team-core', scopes, expiresAt: null }) });
      const body = await created.json().catch(() => ({}));
      if (!created.ok || !body.data?.rawApiKey) { console.error('n8n api key ' + created.status); process.exit(1); }
      process.stdout.write(body.data.rawApiKey);
    });`;
  const key = piped(['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'n8n-main', 'node', '-e', script], owner);
  if (!/^[\x21-\x7e]{16,1024}$/.test(key)) throw new Error('n8n API key failed');
  return remember('team-server/n8n-api', key);
}
const teamAdmin = (...args) => output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'team-server',
  'node', '/opt/flow-team/team.cjs', ...args]);
const enrollCode = name => {
  const code = teamAdmin('enroll-code', name).trim();
  if (!/^[A-HJKMNP-Z2-9]{4}(?:-[A-HJKMNP-Z2-9]{4}){3}$/.test(code)) throw new Error('Enrollment code failed');
  return remember('enrollment code: ' + name, code);
};

function relayCall(path, ca, options) { return call(ports.relay, path, ca, options); }
async function teamCall(path, ca, body, token) {
  const answer = await call(ports.team, path, ca, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } });
  // Device tokens exist only in these answers: each one becomes a canary too.
  if (path === '/v1/enroll' && answer.status === 200) remember('device token: ' + body.device, JSON.parse(answer.body).token);
  return answer;
}
function call(port, path, ca, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, ca, headers, timeout: 30_000 }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('Relay timeout')));
    req.end(body);
  });
}
// The nonce of the last test run: it stays in n8n's execution data and proves the dump is read (S5-11).
let checkNonce;
async function check({ ca, relayCa, core } = {}) {
  const nonce = checkNonce = randomUUID();
  // n8n publishes no port: the webhook is called from inside the main container.
  const script = "fetch('http://127.0.0.1:5678/webhook/stand-check', { method: 'POST', headers: { 'content-type': 'application/json' }," +
    " body: JSON.stringify({ nonce: process.env.STAND_NONCE }), signal: AbortSignal.timeout(60000) })" +
    ".then(async r => { if (!r.ok) throw new Error('n8n webhook answered ' + r.status); process.stdout.write(await r.text()); })" +
    ".catch(e => { console.error(e.message); process.exit(1); })";
  const answer = JSON.parse(output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', '-e', 'STAND_NONCE=' + nonce,
    'n8n-main', 'node', '-e', script]));
  if (answer.nonce !== nonce || !answer.executionId) throw new Error('Unexpected n8n answer');
  // In queue mode the main process only enqueues: the worker log must name this execution.
  const id = String(answer.executionId);
  const worker = output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'logs', '--no-log-prefix', 'n8n-worker']);
  const main = output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'logs', '--no-log-prefix', 'n8n-main']);
  if (!worker.includes(`Worker finished execution ${id} `)) throw new Error('The worker did not run execution ' + id);
  if (main.includes(`Worker started execution ${id} `)) throw new Error('The main process ran execution ' + id);
  say(`n8n: воркер выполнил тестовый запуск ${id} из очереди Redis`);
  if (relayCa) {
    // The relay's certificate is its own: a client that trusts the team core does not trust it (S5-14).
    if (await relayCall('/v1/health', ca).then(() => true, () => false)) throw new Error('The relay presents the team core certificate');
    const health = await relayCall('/v1/health', relayCa);
    if (health.status !== 200) throw new Error('Relay health answered ' + health.status);
    const forged = await relayCall('/hooks/sentry', relayCa, { method: 'POST', body: '{}',
      headers: { 'content-type': 'application/json', 'sentry-hook-resource': 'issue', 'sentry-hook-signature': '0'.repeat(64) } });
    if (forged.status !== 401) throw new Error('Relay accepted an unsigned hook: ' + forged.status);
    const pull = await relayCall('/v1/pull', relayCa, { method: 'POST',
      body: JSON.stringify({ protocol: 1, consumer: 'team-core', after: 0, limit: 1, waitSeconds: 0 }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + core } });
    if (pull.status !== 200) throw new Error('Relay pull answered ' + pull.status);
    say('relay: TLS на 127.0.0.1 со своим сертификатом, неподписанный хук отклонён, потребитель team-core авторизован');
  }
}

// The team core path of S5-06: a device enrolls with a one-time code, publishes an approved
// team copy, gets the same answer for a repeated card and unpublishes it again.
async function checkTeam(ca) {
  const { graphDigest } = await import(pathToFileURL(join(root, 'packages/config/dist/index.js')).href);
  const { summaryGraph } = await import(pathToFileURL(join(root, 'packages/shared/dist/index.js')).href);
  const enrolled = await teamCall('/v1/enroll', ca, { protocol: 1, code: enrollCode('Проверка стенда'), device: 'Проверка стенда',
    platform: 'darwin', appVersion: '0.5.0' });
  if (enrolled.status !== 200) throw new Error('Team enrollment answered ' + enrolled.status);
  const { token } = JSON.parse(enrolled.body);
  const graph = { ...summaryGraph('stand-team', 'billing', 'billing'), deployment: 'team' };
  const version = { revision: 1, digest: graphDigest(graph), graph };
  const publication = { protocol: 1, card: { id: randomUUID(), digest: createHash('sha256').update('stand-card').digest('hex') },
    action: 'publish', version, previous: null };
  for (let attempt = 0; attempt < 2; attempt++) {
    const published = await teamCall('/v1/publications', ca, publication, token);
    if (published.status !== 200 || JSON.parse(published.body).status !== 'active') throw new Error('Team publication answered ' + published.status);
  }
  const stale = await teamCall('/v1/publications', ca, { ...publication, card: { ...publication.card, id: randomUUID() } }, token);
  if (stale.status !== 409) throw new Error('A stale publication was accepted: ' + stale.status);
  const off = await teamCall('/v1/publications', ca, { ...publication, card: { ...publication.card, id: randomUUID() }, action: 'unpublish',
    previous: { revision: 1, digest: version.digest } }, token);
  if (off.status !== 200 || JSON.parse(off.body).status !== 'inactive') throw new Error('Team unpublish answered ' + off.status);
  say('ядро команды: устройство подключено по коду, утверждённая копия развёрнута в n8n с узлами «Потока», устаревшая отклонена, снятие прошло');
}

// n8n answers only inside the stand: the key goes into n8n-main by pipe, the execution comes out.
function execution(apiKey, id) {
  const script = `let key = ''; process.stdin.on('data', d => key += d).on('end', async () => {
    const r = await fetch('http://127.0.0.1:5678/api/v1/executions/${Number(id)}', { headers: { 'x-n8n-api-key': key } });
    if (!r.ok) { console.error('n8n execution ' + r.status); process.exit(1); }
    const { finished, status, workflowId } = await r.json();
    process.stdout.write(JSON.stringify({ finished, status, workflowId }));
  });`;
  return JSON.parse(piped(['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'n8n-main', 'node', '-e', script], apiKey));
}
const sessionLog = (service, home) => output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', service,
  'sh', '-c', `cat ${home}/logs/sessions/*.jsonl`]).split('\n').filter(Boolean).map(line => JSON.parse(line));

// S5-07: the «Агент» step of a team workflow runs on an n8n worker, goes through the team
// core's node bridge to the agent machine and comes back from a recorded thread. Two runs
// share the machine's single slot, so one waits for the other; the screen is refused on a
// machine without computer use.
async function checkAgents(ca, apiKey) {
  const { graphDigest } = await import(pathToFileURL(join(root, 'packages/config/dist/index.js')).href);
  const { connectSteps, workflowDocument } = await import(pathToFileURL(join(root, 'packages/shared/dist/index.js')).href);
  const enrolled = await teamCall('/v1/enroll', ca, { protocol: 1, code: enrollCode('Проверка агентов'), device: 'Проверка агентов',
    platform: 'darwin', appVersion: '0.5.0' });
  if (enrolled.status !== 200) throw new Error('Team enrollment answered ' + enrolled.status);
  const { token } = JSON.parse(enrolled.body);
  const nodes = [{ id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
    parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } }];
  const graph = workflowDocument.parse({ schemaVersion: 1, id: 'stand-agent', name: 'Агент на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
  const version = { revision: 1, digest: graphDigest(graph), graph };
  const card = () => ({ id: randomUUID(), digest: createHash('sha256').update('stand-agent').digest('hex') });
  const published = await teamCall('/v1/publications', ca, { protocol: 1, card: card(), action: 'publish', version, previous: null }, token);
  if (published.status !== 200 || JSON.parse(published.body).status !== 'active') throw new Error('Agent workflow publication answered ' + published.status);
  const runs = [0, 1].map(() => JSON.parse(teamAdmin('run', 'stand-agent')));
  const deadline = Date.now() + 90_000;
  for (const run of runs) {
    let state;
    do {
      if (Date.now() > deadline) throw new Error('Execution ' + run.executionId + ' did not finish');
      await new Promise(resolve => setTimeout(resolve, 1000));
      state = execution(apiKey, run.executionId);
    } while (!state.finished && !['success', 'error', 'crashed', 'canceled'].includes(state.status));
    if (state.status !== 'success') throw new Error('Execution ' + run.executionId + ' ended with ' + state.status);
  }
  const worker = output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'logs', '--no-log-prefix', 'n8n-worker']);
  for (const run of runs) if (!worker.includes(`Worker finished execution ${run.executionId} `)) throw new Error('The worker did not run ' + run.executionId);
  const core = sessionLog('team-server', '/var/lib/flow-team');
  const answered = core.filter(line => line.event === 'team.run.step' && line.data?.outcome === 'done').map(line => line.data.run);
  if (!runs.every(run => answered.includes(run.runId))) throw new Error('The agent step did not finish for every run');
  const host = sessionLog('agent-host', '/var/lib/flow-agent');
  const granted = host.filter(line => line.event === 'agent.lease.granted');
  if (granted.length < 2 || granted.some(line => line.data.busy > line.data.total || line.data.total !== 1))
    throw new Error('The agent machine exceeded its slots');
  if (!host.some(line => line.event === 'agent.lease.refused' && line.data.reason === 'slots'))
    throw new Error('The two runs never competed for the slot');
  if (host.filter(line => line.event === 'agent.thread.done').length < 2) throw new Error('The recorded thread did not finish twice');
  // The screen: the team core's token, a lease that asks for it, on a Linux machine without computer use.
  const screen = `const token = require('fs').readFileSync('/run/flow-secrets/agent-host', 'utf8').trim();
    const lease = screen => fetch('http://agent-host:8790/v1/leases', { method: 'POST', headers: { 'content-type': 'application/json',
      authorization: 'Bearer ' + token }, body: JSON.stringify({ protocol: 1, runId: crypto.randomUUID(), executionId: '1', screen }) });
    (async () => {
      const anonymous = await fetch('http://agent-host:8790/v1/status');
      const refused = await lease(true);
      const status = await (await fetch('http://agent-host:8790/v1/status', { headers: { authorization: 'Bearer ' + token } })).json();
      process.stdout.write(JSON.stringify({ anonymous: anonymous.status, screen: refused.status, status }));
    })().catch(e => { console.error(e.message); process.exit(1); });`;
  const probe = JSON.parse(output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'team-server', 'node', '-e', screen]));
  if (probe.anonymous !== 401 || probe.screen !== 409 || probe.status.screen !== null || probe.status.slots.busy !== 0)
    throw new Error('Unexpected agent machine state: ' + JSON.stringify(probe));
  const off = await teamCall('/v1/publications', ca, { protocol: 1, card: card(), action: 'unpublish', version,
    previous: { revision: 1, digest: version.digest } }, token);
  if (off.status !== 200) throw new Error('Agent workflow unpublish answered ' + off.status);
  say('машина агентов: шаг «Агент» двух прогонов выполнен воркером n8n через ядро команды по записанному треду, ' +
    'один слот не превышен, второй прогон ждал, экран без computer use не выдан');
}

// S5-08: the «Одобрение» step after «Агент» stops the execution on a team card. A desktop that
// was closed meanwhile gets the card once from its cursor; forged, stale and repeated decisions
// are refused; the owner's decision resumes the execution in n8n.
async function checkApprovals(ca, apiKey) {
  const { graphDigest } = await import(pathToFileURL(join(root, 'packages/config/dist/index.js')).href);
  const { connectSteps, workflowDocument } = await import(pathToFileURL(join(root, 'packages/shared/dist/index.js')).href);
  const { openStorage } = await import(pathToFileURL(join(root, 'packages/db/dist/index.js')).href);
  const device = async name => {
    const enrolled = await teamCall('/v1/enroll', ca, { protocol: 1, code: enrollCode(name), device: name, platform: 'darwin', appVersion: '0.5.0' });
    if (enrolled.status !== 200) throw new Error('Team enrollment answered ' + enrolled.status);
    return JSON.parse(enrolled.body);
  };
  const { token, server } = await device('Проверка одобрений');
  const stranger = (await device('Посторонний')).token;
  const nodes = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  const graph = workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
  const version = { revision: 1, digest: graphDigest(graph), graph };
  const card = () => ({ id: randomUUID(), digest: createHash('sha256').update('stand-approval').digest('hex') });
  const published = await teamCall('/v1/publications', ca, { protocol: 1, card: card(), action: 'publish', version, previous: null }, token);
  if (published.status !== 200 || JSON.parse(published.body).status !== 'active') throw new Error('Approval workflow publication answered ' + published.status);
  const run = JSON.parse(teamAdmin('run', 'stand-approval'));
  const settle = async goal => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (Date.now() > deadline) throw new Error('Execution ' + run.executionId + ' did not reach ' + goal);
      await new Promise(resolve => setTimeout(resolve, 1000));
      const state = execution(apiKey, run.executionId);
      if (state.status === goal) return;
      if (['error', 'crashed', 'canceled'].includes(state.status)) throw new Error('Execution ' + run.executionId + ' ended with ' + state.status);
    }
  };
  await settle('waiting');
  // S5-10: the owner sees the server run, its agent machine and the card while n8n waits.
  const overview = async (who, check, goal) => {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const answer = await teamCall('/v1/runs', ca, undefined, who);
      if (answer.status !== 200) throw new Error('Team runs answered ' + answer.status);
      const view = JSON.parse(answer.body);
      if (check(view)) return view;
      if (Date.now() > deadline) throw new Error('The overview did not show ' + goal);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  };
  const mine = view => view.runs.find(item => item.id === run.runId);
  const waiting = await overview(token, view => mine(view)?.phase === 'waiting' && !!mine(view).card, 'a waiting run');
  if (mine(waiting).host !== 'stand-agent' || mine(waiting).step !== 'Сводка агента' || waiting.server !== server)
    throw new Error('The overview lost the agent step of the run');
  if (waiting.engine?.workers !== 1 || waiting.engine.slots.total !== 2 || waiting.agents?.hosts !== 1 || waiting.agents.online !== 1)
    throw new Error('The overview lost the server slots: ' + JSON.stringify([waiting.engine, waiting.agents]));
  if ((await overview(stranger, () => true, 'any answer')).runs.length) throw new Error('Another user sees the server run');

  // The desktop opens after the card appeared: its core stores the page and the cursor together.
  const home = mkdtempSync(join(tmpdir(), 'flow-stand-desktop-'));
  try {
    for (const name of ['backups', 'state']) mkdirSync(join(home, name));
    const open = () => openStorage(home, { mode: 'replay', migrationsFolder: join(root, 'packages/db/migrations') });
    const pull = async after => {
      const answer = await teamCall('/v1/inbox?after=' + after, ca, undefined, token);
      if (answer.status !== 200) throw new Error('Team inbox answered ' + answer.status);
      return JSON.parse(answer.body);
    };
    let db = await open();
    const page = await pull(db.teamCards.cursor(server));
    const shown = db.teamCards.accept(server, 0, page).filter(item => item.runId === run.runId);
    db.close();
    db = await open();
    const again = await pull(db.teamCards.cursor(server));
    const stored = db.teamCards.list(server).filter(item => item.runId === run.runId);
    db.close();
    if (shown.length !== 1 || again.items.length || stored.length !== 1) throw new Error('The team card did not arrive exactly once');
    const item = stored[0];
    if (item.status !== 'pending' || item.content.kind !== 'report' || item.content.step !== 'Сводка агента')
      throw new Error('Unexpected team card: ' + JSON.stringify({ status: item.status, kind: item.content.kind }));
    const strangerPage = JSON.parse((await teamCall('/v1/inbox?after=0', ca, undefined, stranger)).body);
    if (strangerPage.items.length) throw new Error('Another user sees the team card');

    const decide = (patch, who = token) => teamCall('/v1/inbox/decisions', ca, { server,
      decision: { id: item.id, version: item.version, digest: item.digest, decision: 'approve', ...patch } }, who);
    const refused = [
      (await decide({ digest: 'f'.repeat(64) })).status, (await decide({ version: 2 })).status,
      (await decide({}, stranger)).status, (await teamCall('/v1/inbox/decisions', ca, { server: randomUUID(),
        decision: { id: item.id, version: item.version, digest: item.digest, decision: 'approve' } }, token)).status,
    ];
    if (refused.join() !== '409,409,404,409') throw new Error('A forged or stale decision was not refused: ' + refused.join());
    const approved = await decide({});
    if (approved.status !== 200 || JSON.parse(approved.body).status !== 'approved') throw new Error('The decision answered ' + approved.status);
    if ((await decide({})).status !== 409) throw new Error('A repeated decision was accepted');
  } finally { rmSync(home, { recursive: true, force: true }); }

  await settle('success');
  const finished = await overview(token, view => mine(view)?.phase === 'completed', 'the completed run');
  if (finished.totals.completed < 1 || mine(finished).card !== null) throw new Error('The overview did not count the completed run');
  const core = sessionLog('team-server', '/var/lib/flow-team');
  if (!core.some(line => line.event === 'team.inbox.resumed' && line.data?.run === run.runId)) throw new Error('The core did not resume the run');
  if (!core.some(line => line.event === 'team.run.decision' && line.data?.run === run.runId && line.data?.outcome === 'approved'))
    throw new Error('The decision step did not read the approval');
  if (JSON.stringify(core).includes('webhook-waiting')) throw new Error('A resume address reached the log');
  const off = await teamCall('/v1/publications', ca, { protocol: 1, card: card(), action: 'unpublish', version,
    previous: { revision: 1, digest: version.digest } }, token);
  if (off.status !== 200) throw new Error('Approval workflow unpublish answered ' + off.status);
  say('одобрения: прогон остановлен на карточке после шага «Агент», закрытый десктоп получил её один раз, ' +
    'подменённое, устаревшее, чужое и повторное решения отклонены, одобрение возобновило выполнение в n8n');
  say('обзор: владелец видит серверный прогон с машиной агентов и карточкой, слоты воркеров и машин агентов, ' +
    'завершение по данным n8n; другой пользователь прогон не видит');
}

// S5-12: turbo with the stand's cache. Tokens and the signature key are read from the vault
// into the child's environment only; nothing is printed or written. The certificate is the
// stand's public one in the profile (SSL_CERT_FILE replaces the system roots for turbo).
const cacheCaFile = 'turbo-cache-ca.pem';
function turboEnv({ token = 'turbo-write', key } = {}) {
  const read = file => output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'vault', 'cat', '/run/flow-secrets/' + file]);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TURBO_') && name !== 'SSL_CERT_FILE'));
  return { ...clean, TURBO_API: 'https://127.0.0.1:' + ports.cache, TURBO_TEAM: 'flow', TURBO_TELEMETRY_DISABLED: '1',
    SSL_CERT_FILE: join(process.env.FLOW_HOME ?? join(root, '.flow-dev', 'home'), 'state', cacheCaFile),
    ...(token ? { TURBO_TOKEN: read('turbo-cache/' + token) } : {}),
    TURBO_REMOTE_CACHE_SIGNATURE_KEY: key ?? read('turbo-client/signature-key') };
}
function turbo(args, environment) {
  const result = spawnSync('pnpm', ['turbo', ...args], { cwd: root, env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error('turbo ' + args[0] + ' failed: ' + (result.stderr || '').split('\n').filter(Boolean).slice(-3).join(' '));
  const cached = /Cached:\s+(\d+) cached, (\d+) total/.exec(result.stdout);
  if (!cached) throw new Error('turbo printed no cache summary');
  return { cached: Number(cached[1]), total: Number(cached[2]) };
}

// A build on this Mac against the stand's cache: the first run uploads, a run with an empty local
// cache gets every task from the cache, a run without a token works as before and never calls it,
// a reader cannot upload, and an artifact signed with another key is not used.
async function checkCache(ca) {
  const reader = turboEnv({ token: 'turbo-read' }).TURBO_TOKEN;
  const stats = async () => {
    const answer = await call(ports.cache, '/v1/stats?slug=flow', ca, { headers: { authorization: 'Bearer ' + reader } });
    if (answer.status !== 200) throw new Error('Cache stats answered ' + answer.status);
    return JSON.parse(answer.body);
  };
  const folder = mkdtempSync(join(tmpdir(), 'flow-stand-turbo-'));
  try {
    const build = (name, environment, ...flags) => turbo(['run', 'build', '--filter=@flow/shared', '--cache-dir=' + join(folder, name),
      '--output-logs=none', ...flags], environment);
    const before = await stats();
    const first = build('a', turboEnv());
    const stored = await stats();
    if (first.cached !== 0 || stored.stored - before.stored !== first.total) throw new Error('The first build did not fill the cache');
    const second = build('b', turboEnv());
    const read = await stats();
    if (second.cached !== second.total || read.hits - stored.hits !== second.total) throw new Error('The second build did not use the cache: ' + JSON.stringify(second));
    const plain = build('c', turboEnv({ token: null }));
    if (plain.cached !== 0 || JSON.stringify(await stats()) !== JSON.stringify(read)) throw new Error('A build without a token reached the cache');
    build('d', turboEnv({ token: 'turbo-read' }), '--force');
    const refused = await stats();
    if (refused.refused - read.refused !== second.total || refused.stored !== read.stored) throw new Error('A reader uploaded to the cache');
    const foreign = build('e', turboEnv({ key: remember('turbo: чужой ключ подписи', randomBytes(32).toString('base64url')) }));
    const after = await stats();
    if (foreign.cached !== 0 || after.kept - refused.kept !== foreign.total) throw new Error('An artifact with another signature was used or replaced');
    say(`кэш Turborepo: первая сборка заполнила кэш (${first.total} задачи), сборка с пустым локальным кэшем взяла все из кэша стенда, ` +
      'без токена сборка прошла без обращений к нему, токен чтения не выгрузил артефакт, чужая подпись отклонена, артефакт не заменён');
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

// S5-13: failures of the team server. Runs on a stand that is up: `pnpm stand failures` or at the
// end of `up`. The recorded thread of «Сбои на стенде» lasts 15 s, so the worker, Redis or the
// core can go away while it runs; every run is checked for its end, its threads and its card.
const composeArgs = (...args) => ['compose', '-f', join(here, 'compose.yaml'), ...args];
function vaultSecret(file) { return output('docker', composeArgs('exec', '-T', 'vault', 'cat', '/run/flow-secrets/' + file)); }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms, goal) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + goal);
    await pause(1000);
  }
}
function restartService(service, how) {
  if (how === 'kill') run('docker', composeArgs('kill', '-s', 'SIGKILL', service), { stdio: 'ignore' });
  else run('docker', composeArgs('restart', service), { stdio: 'ignore' });
  run('docker', composeArgs('up', '--detach', '--wait', '--wait-timeout', '180', '--no-recreate', service), { stdio: 'ignore' });
}

async function checkFailures(ca = readFileSync(join(process.env.FLOW_HOME ?? join(root, '.flow-dev', 'home'), 'state', 'team-ca.pem'), 'utf8'),
  apiKey = vaultSecret('team-server/n8n-api')) {
  const { graphDigest } = await import(pathToFileURL(join(root, 'packages/config/dist/index.js')).href);
  const { connectSteps, workflowDocument } = await import(pathToFileURL(join(root, 'packages/shared/dist/index.js')).href);
  const enrolled = await teamCall('/v1/enroll', ca, { protocol: 1, code: enrollCode('Проверка сбоев'), device: 'Проверка сбоев',
    platform: 'darwin', appVersion: '0.5.0' });
  if (enrolled.status !== 200) throw new Error('Team enrollment answered ' + enrolled.status);
  const { token, server } = JSON.parse(enrolled.body);
  const nodes = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки и назови самую частую.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  const graph = workflowDocument.parse({ schemaVersion: 1, id: 'stand-failures', name: 'Сбои на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
  const version = { revision: 1, digest: graphDigest(graph), graph };
  const card = { id: randomUUID(), digest: createHash('sha256').update('stand-failures').digest('hex') };
  const published = await teamCall('/v1/publications', ca, { protocol: 1, card, action: 'publish', version, previous: null }, token);
  // A repeated `pnpm stand failures` finds the copy already published.
  if (published.status !== 409 && (published.status !== 200 || JSON.parse(published.body).status !== 'active'))
    throw new Error('Failure workflow publication answered ' + published.status);

  const hostLog = () => sessionLog('agent-host', '/var/lib/flow-agent');
  const coreLog = () => sessionLog('team-server', '/var/lib/flow-team');
  const count = (runId, event) => hostLog().filter(line => line.event === event && line.data?.run === runId).length;
  const phase = async runId => {
    const answer = await teamCall('/v1/runs', ca, undefined, token);
    return answer.status === 200 ? JSON.parse(answer.body).runs.find(item => item.id === runId)?.phase : undefined;
  };
  const cards = async runId => JSON.parse((await teamCall('/v1/inbox?after=0', ca, undefined, token)).body).items.filter(item => item.runId === runId);
  const pending = (runId, goal) => until(async () => (await cards(runId)).find(item => item.status === 'pending'), 120_000, goal);
  const decide = item => teamCall('/v1/inbox/decisions', ca, { server,
    decision: { id: item.id, version: item.version, digest: item.digest, decision: 'approve' } }, token);
  const start = async () => {
    const started = JSON.parse(teamAdmin('run', 'stand-failures'));
    await until(() => count(started.runId, 'agent.thread.started') > 0, 180_000, 'the agent thread of ' + started.runId);
    return started;
  };
  const ends = async (runId, want, goal) => {
    const got = await until(async () => {
      const found = await phase(runId);
      return ['completed', 'failed', 'interrupted', 'cancelled'].includes(found) && found;
    }, 300_000, goal);
    if (got !== want) throw new Error(`${goal}: the run ended ${got}, expected ${want}`);
  };
  // Each run starts its thread once; `done` says whether that thread finished.
  const once = (runId, done) => {
    const started = count(runId, 'agent.thread.started');
    const finished = count(runId, 'agent.thread.done');
    if (started !== 1 || finished !== done) throw new Error(`Run ${runId}: ${started} threads started, ${finished} finished`);
  };

  // The worker dies mid-thread: n8n gives up on the stalled job and never runs it again.
  const worker = await start();
  restartService('n8n-worker', 'kill');
  await ends(worker.runId, 'interrupted', 'the run of a killed worker');
  once(worker.runId, 0);
  if (count(worker.runId, 'agent.thread.interrupted') !== 1) throw new Error('The thread of a killed worker was not stopped');
  const core = coreLog();
  if (!core.some(line => line.event === 'team.bridge.left') || core.some(line => line.event === 'team.bridge.failed'))
    throw new Error('A worker that left was logged as a core error');
  say(`сбои: воркер n8n убит во время шага агента — выполнение ${execution(apiKey, worker.executionId).status}, прогон прерван, ` +
    'тред остановлен и не повторён');

  // Redis restarts mid-thread and again while the run waits for its decision.
  const redis = await start();
  restartService('redis', 'restart');
  const waiting = await pending(redis.runId, 'the card after a Redis restart');
  restartService('redis', 'restart');
  if ((await decide(waiting)).status !== 200) throw new Error('A decision after a Redis restart was refused');
  await ends(redis.runId, 'completed', 'the run across Redis restarts');
  once(redis.runId, 1);
  if ((await cards(redis.runId)).length !== 1) throw new Error('A Redis restart repeated the card');
  say('сбои: Redis перезапущен во время шага агента и во время ожидания решения — прогон продолжился, тред один, карточка одна, решение применено');

  // The core dies mid-thread: the worker's step fails with it, and the core interrupts the run at start.
  const lost = await start();
  restartService('team-server', 'kill');
  await ends(lost.runId, 'interrupted', 'the run of a killed core');
  once(lost.runId, 0);
  if (count(lost.runId, 'agent.thread.interrupted') !== 1) throw new Error('The thread of a killed core was not stopped');
  if (!coreLog().some(line => line.event === 'team.run.interrupted')) throw new Error('The core did not interrupt the lost run');
  say('сбои: ядро убито во время шага агента — после запуска прогон прерван, тред остановлен и не повторён');

  // The core restarts while a run waits, and n8n is out when the decision comes: it is refused and kept.
  const outage = await start();
  const item = await pending(outage.runId, 'the card before a core restart');
  restartService('team-server', 'restart');
  run('docker', composeArgs('pause', 'n8n-main'), { stdio: 'ignore' });
  let refused;
  try { refused = await decide(item); } finally { run('docker', composeArgs('unpause', 'n8n-main'), { stdio: 'ignore' }); }
  if (refused.status !== 503) throw new Error('A decision while n8n was out answered ' + refused.status);
  const kept = await cards(outage.runId);
  if (kept.length !== 1 || kept[0].status !== 'pending' || kept[0].version !== item.version) throw new Error('A refused decision changed the card');
  if ((await decide(item)).status !== 200) throw new Error('The decision after the outage was refused');
  if ((await decide(item)).status !== 409) throw new Error('The same decision was taken twice');
  await ends(outage.runId, 'completed', 'the run after a core restart and an n8n outage');
  once(outage.runId, 1);
  say('сбои: ядро перезапущено во время ожидания, решение при недоступном n8n отклонено (503) и не потеряно, ' +
    'после восстановления принято один раз, прогон завершён');
}

// S5-15: a test Sentry webhook, signed with the relay's key from the vault, to the relay on 127.0.0.1.
// The title is the one the recorded thread of «Разбор ошибок» answers.
const hookTitle = 'Повторная оплата в корзине';
async function sentryHook(title = hookTitle, id = String(300 + Math.floor(Math.random() * 600))) {
  const secret = vaultSecret('relay/relay-sentry');
  const relayCa = vaultSecret('relay/relay-tls.crt');
  const time = new Date().toISOString();
  const body = JSON.stringify({ action: 'created', data: { issue: { id, shortId: 'PAY-' + id, title, level: 'error', status: 'unresolved',
    project: { slug: 'billing-api' }, firstSeen: time, lastSeen: time } } });
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  const answer = await relayCall('/hooks/sentry', relayCa, { method: 'POST', body,
    headers: { 'content-type': 'application/json', 'sentry-hook-resource': 'issue', 'sentry-hook-signature': signature } });
  if (answer.status !== 202 || JSON.parse(answer.body).status !== 'stored') throw new Error('The relay did not store the test hook: ' + answer.status);
  return id;
}

// S5-15: what leaves the stand. Counters in the colima VM count packets the stand's compose
// networks send to addresses outside private, loopback, link-local and multicast ranges.
// The VM's own traffic (colima, NTP) is counted apart and not attributed to the stand.
const privateRanges = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '224.0.0.0/4', '255.255.255.255/32'];
const vm = script => output('colima', ['ssh', '--profile', profile, '--', 'sudo', 'sh', '-c', script]);
// TEST-NET-1 (RFC 5737): a documentation address that reaches nobody, used to prove the counter counts.
const canaryAddress = '192.0.2.1';
function egressStart() {
  const chain = (name, hook) => [
    `iptables -N ${name} 2>/dev/null || iptables -F ${name}`,
    ...privateRanges.map(range => `iptables -A ${name} -d ${range} -j RETURN`),
    // Where packets out go is logged (destination only, rate-limited) so the report can name them.
    `iptables -A ${name} -m limit --limit 20/min -j LOG --log-prefix "${name}: "`,
    `iptables -A ${name} -m comment --comment flow-external -j RETURN`,
    `while iptables -D ${hook} 2>/dev/null; do :; done`,
    `iptables -I ${hook}`,
  ];
  const [forward, own] = [chain('FLOW-EGRESS', 'DOCKER-USER -i br-+ -j FLOW-EGRESS'), chain('FLOW-VM', 'OUTPUT -j FLOW-VM')];
  vm([...forward, ...own, 'iptables -Z FLOW-EGRESS', 'iptables -Z FLOW-VM', 'dmesg -C'].join(' && '));
  // Positive control: one connection attempt from the relay (on a network with a way out) to the
  // documentation address must show up, or the measurement would prove nothing.
  output('docker', composeArgs('exec', '-T', 'relay', 'node', '-e',
    `require('net').connect(9, '${canaryAddress}').on('error', () => {}); setTimeout(() => process.exit(0), 1500)`));
  const control = egressReport();
  if (control.stand.external.packets < 1) throw new Error('The egress counter did not see the control packet');
  vm('iptables -Z FLOW-EGRESS && iptables -Z FLOW-VM && dmesg -C');
  return { at: new Date().toISOString(), control: control.stand.external.packets };
}
function egressReport() {
  const read = name => {
    const rules = vm(`iptables -L ${name} -v -x -n`).split('\n').filter(line => /^\s*\d+\s+\d+\s+RETURN/.test(line));
    const counted = (line = '') => { const [packets, bytes] = line.trim().split(/\s+/).map(Number); return { packets, bytes }; };
    return { external: counted(rules.find(line => line.includes('flow-external'))),
      inside: rules.filter(line => !line.includes('flow-external')).reduce((sum, line) => sum + counted(line).packets, 0) };
  };
  const log = vm('dmesg');
  const targets = name => [...new Set([...log.matchAll(new RegExp(name + ': .*?DST=(\\S+).*?PROTO=(\\S+)(?:.*?DPT=(\\d+))?', 'g'))]
    .map(([, dst, proto, port]) => dst + ' ' + proto + (port ? ':' + port : '')))];
  return { stand: { ...read('FLOW-EGRESS'), targets: targets('FLOW-EGRESS') }, vm: { ...read('FLOW-VM'), targets: targets('FLOW-VM') } };
}

function reportEgress(counting) {
  const report = egressReport();
  console.log(JSON.stringify({ since: counting?.at ?? null, control: counting?.control ?? null, ...report }));
  if (report.stand.external.packets !== 0)
    throw new Error(`The stand sent ${report.stand.external.packets} packets outside private ranges`);
  say(`исходящие: из сетей стенда за пределы частных диапазонов — 0 пакетов (контрольный пакет на ${canaryAddress} счётчик увидел); ` +
    `собственный трафик VM наружу: ${report.vm.external.packets} пакетов` + (report.vm.targets.length ? ' → ' + report.vm.targets.join(', ') : ''));
  return report;
}

// S5-15: the control scenario of stage 5 without any desktop. Two team workflows are published as
// a desktop does after its «Входящие» approve them; then a Sentry webhook arrives at the relay and a
// schedule slot comes due, both run on the server with the agent step on the agent machine, and
// both stop on a team card. One decision approves, the other rejects: the rejected run ends without
// its draft step. A device pulls relay events through the core, and a revoked one gets nothing.
async function checkAcceptance(ca = readFileSync(join(process.env.FLOW_HOME ?? join(root, '.flow-dev', 'home'), 'state', 'team-ca.pem'), 'utf8')) {
  const { graphDigest } = await import(pathToFileURL(join(root, 'packages/config/dist/index.js')).href);
  const { connectSteps, summaryGraph, workflowDocument } = await import(pathToFileURL(join(root, 'packages/shared/dist/index.js')).href);
  const enrolled = await teamCall('/v1/enroll', ca, { protocol: 1, code: enrollCode('Приёмка'), device: 'Приёмка',
    platform: 'darwin', appVersion: '0.5.0' });
  if (enrolled.status !== 200) throw new Error('Team enrollment answered ' + enrolled.status);
  const { token, server, deviceId } = JSON.parse(enrolled.body);
  // The graph the desktop's template makes, with the team approval after the agent step.
  const graph = (id, name, trigger) => {
    const base = summaryGraph(id, 'billing-api', 'billing');
    const nodes = [...base.nodes.slice(0, 2), { id: 'approval-1', name: 'Одобрение', type: 'approval', position: [500, 0], parameters: {} },
      { ...base.nodes[2], position: [750, 0] }];
    return workflowDocument.parse({ ...base, name, deployment: 'team', trigger, nodes, connections: connectSteps(nodes) });
  };
  const slot = new Date(Math.ceil((Date.now() + 75_000) / 60_000) * 60_000);
  const workflows = [
    graph('stand-error-triage', 'Разбор ошибок', { kind: 'event', source: 'sentry', event: 'issue.created' }),
    graph('stand-morning', 'Утренний разбор', { kind: 'schedule', cron: `${slot.getUTCMinutes()} ${slot.getUTCHours()} * * *`, timeZone: 'UTC', catchUp: false }),
  ];
  for (const document of workflows) {
    const version = { revision: 1, digest: graphDigest(document), graph: document };
    const card = { id: randomUUID(), digest: createHash('sha256').update(document.id).digest('hex') };
    const published = await teamCall('/v1/publications', ca, { protocol: 1, card, action: 'publish', version, previous: null }, token);
    if (published.status !== 200 || JSON.parse(published.body).status !== 'active') throw new Error(document.id + ' publication answered ' + published.status);
  }
  // The device subscribes through the core: its first pull starts at the end of the queue.
  const pull = (after, who = token) => teamCall('/v1/relay/pull', ca, { protocol: 1, after, limit: 50, waitSeconds: 0 }, who);
  const first = await pull(0);
  if (first.status !== 200) throw new Error('Device relay pull answered ' + first.status);

  const hook = await sentryHook();
  const runs = async () => JSON.parse((await teamCall('/v1/runs', ca, undefined, token)).body).runs;
  const of = (list, id) => list.find(item => item.workflowId === id);
  const waiting = await until(async () => {
    const list = await runs();
    return workflows.every(item => of(list, item.id)?.phase === 'waiting' && of(list, item.id).card) && list;
  }, 240_000, 'both runs waiting on a card');
  const event = of(waiting, 'stand-error-triage');
  const morning = of(waiting, 'stand-morning');
  if (Date.parse(morning.createdAt) < slot.getTime()) throw new Error('The schedule fired before its slot');
  const core = sessionLog('team-server', '/var/lib/flow-team');
  if (!core.some(line => line.event === 'team.trigger.event' && line.data?.workflow === 'stand-error-triage'))
    throw new Error('The relay event did not start «Разбор ошибок»');
  if (!core.some(line => line.event === 'team.trigger.schedule' && line.data?.workflow === 'stand-morning' && line.data?.slot === slot.toISOString()))
    throw new Error('The schedule did not start «Утренний разбор» at ' + slot.toISOString());
  const host = sessionLog('agent-host', '/var/lib/flow-agent');
  for (const run of [event, morning]) if (!host.some(line => line.event === 'agent.thread.done' && line.data?.run === run.id))
    throw new Error('The agent step of ' + run.workflowId + ' did not run on the agent machine');

  // The device got the event through the core, and the core alone holds the relay token.
  const page = await pull(JSON.parse(first.body).next);
  const pulled = page.status === 200 ? JSON.parse(page.body).events : [];
  if (!pulled.some(item => item.event.externalId === hook)) throw new Error('The device did not get the relay event through the core');
  const acked = await teamCall('/v1/relay/ack', ca, { protocol: 1, through: pulled.at(-1).sequence }, token);
  if (acked.status !== 200) throw new Error('Device relay ack answered ' + acked.status);

  const cards = JSON.parse((await teamCall('/v1/inbox?after=0', ca, undefined, token)).body).items;
  const cardOf = run => cards.find(item => item.runId === run.id && item.status === 'pending');
  const decide = (item, decision) => teamCall('/v1/inbox/decisions', ca, { server,
    decision: { id: item.id, version: item.version, digest: item.digest, decision } }, token);
  if (!cardOf(event) || !cardOf(morning)) throw new Error('A team card is missing');
  if (!cardOf(event).content.report.includes('PAY-311')) throw new Error('The card does not show the agent report on the event');
  if ((await decide(cardOf(event), 'approve')).status !== 200) throw new Error('The approval was refused');
  if ((await decide(cardOf(morning), 'reject')).status !== 200) throw new Error('The rejection was refused');
  const ended = await until(async () => {
    const list = await runs();
    return [event, morning].every(run => ['completed', 'failed', 'interrupted', 'cancelled'].includes(of(list, run.workflowId)?.phase)) && list;
  }, 120_000, 'both runs ended');
  if (of(ended, 'stand-error-triage').phase !== 'completed' || of(ended, 'stand-morning').phase !== 'completed')
    throw new Error('Unexpected ends: ' + ended.map(item => item.workflowId + ' ' + item.phase).join(', '));
  const internal = sessionLog('team-server', '/var/lib/flow-team').filter(line => line.event === 'team.run.internal' && line.data?.kind === 'compose');
  if (!internal.some(line => line.data.run === event.id)) throw new Error('The approved run did not keep its draft');
  if (internal.some(line => line.data.run === morning.id)) throw new Error('The rejected run went on to its draft');

  // A revoked device gets nothing through the core.
  teamAdmin('revoke', deviceId);
  if ((await pull(0)).status !== 401) throw new Error('A revoked device still pulls relay events');
  for (const document of workflows) teamAdmin('release', document.id);
  say('приёмка: без десктопа webhook Sentry через relay и расписание в ' + slot.toISOString().slice(11, 16) + ' UTC запустили «Разбор ошибок» ' +
    'и «Утренний разбор» на сервере, шаг агента прошёл на машине агентов, обе карточки ждали решения; одобренный прогон сохранил черновик ' +
    'без отправки, отклонённый завершился без него; устройство получило событие через ядро, отозванное — нет');
}

// Entries of a tar stream: name and content. GNU long names and pax paths are followed.
function* tarEntries(bytes) {
  let long;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const head = bytes.subarray(offset, offset + 512);
    if (head.every(byte => byte === 0)) break;
    const field = (start, length) => head.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    const data = bytes.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { long = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type === 'x') { long = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1]; continue; }
    const prefix = field(345, 155);
    const name = long ?? (prefix ? prefix + '/' : '') + field(0, 100);
    long = undefined;
    const link = field(157, 100);
    yield { name, link, data: type === '0' || type === '' || type === '7' ? data : Buffer.alloc(0) };
  }
}
// The content to search: gzip (rotated logs, support archives) is opened, a tar inside it too.
function* readable(name, data) {
  yield { name, data };
  if (data[0] === 0x1f && data[1] === 0x8b) {
    let plain;
    try { plain = gunzipSync(data, { maxOutputLength: 256 * 1024 * 1024 }); } catch { return; }
    yield { name: name + ' (gzip)', data: plain };
    if (plain.length >= 512 && plain.subarray(257, 262).toString('latin1') === 'ustar') {
      for (const inner of tarEntries(plain)) yield { name: name + ':' + inner.name, data: inner.data };
    }
  }
}

// S5-11: no generated value is left in what the stand writes or shows: container logs, container
// settings, the services' own folders (databases, session logs, rotated logs) and the team core's
// support archive. Tokens and codes are searched for as they are and JSON-escaped.
// Exceptions are listed with their reason: each is where its owner has to keep the value.
const kept = [
  // n8n keeps the API keys it issued in its own database: in the data files, the WAL and the dump of that data.
  { secret: 'team-server/n8n-api', where: /^postgres(?::\.\/(?:\d+\/docker\/)?(?:base|pg_wal)\/| dump$)/,
    reason: 'n8n хранит выпущенный им ключ API в своей базе' },
  // n8n writes the encryption key it was given into its settings file on its tmpfs home.
  { secret: 'n8n/encryption-key', where: /^n8n-(?:main|worker):\.\/config$/, reason: 'n8n держит ключ шифрования в своём файле настроек на tmpfs' },
];
function checkSecrets() {
  const support = teamAdmin('support').trim();
  if (!/^logs\/support\/[0-9a-f-]{36}\.tar\.gz$/.test(support)) throw new Error('Team support archive failed');
  const sources = [];
  const services = [...base, 'team-server'];
  for (const service of services) {
    sources.push({ name: 'logs ' + service, data: Buffer.from(output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'logs', '--no-log-prefix', service])) });
  }
  const ids = output('docker', ['compose', '-f', join(here, 'compose.yaml'), 'ps', '-aq']).trim().split('\n').filter(Boolean);
  sources.push({ name: 'docker inspect', data: Buffer.from(output('docker', ['inspect', ...ids])) });
  // Each service's own folder, packed inside the container as its own user and read here.
  const folders = { 'team-server': ['/var/lib/flow-team'], relay: ['/var/lib/flow-relay'], 'agent-host': ['/var/lib/flow-agent'],
    postgres: ['/var/lib/postgresql', '70'], 'n8n-main': ['/home/node/.n8n'], 'n8n-worker': ['/home/node/.n8n'],
    'turbo-cache': ['/var/lib/flow-turbo-cache'] };
  // Postgres compresses long values (TOAST), so its files alone could hide a token inside execution
  // data: the dump holds every row as plain text. The test run's nonce in its execution data must show up.
  const dump = spawnSync('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', '-u', '70', 'postgres',
    'pg_dumpall', '-U', 'postgres'], { cwd: here, env, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (dump.status !== 0) throw new Error('Could not dump the n8n database');
  if (!checkNonce || !dump.stdout.includes(checkNonce)) throw new Error('The n8n database dump is missing the test run');
  sources.push({ name: 'postgres dump', data: dump.stdout });
  let archive = false;
  for (const [service, [folder, user]] of Object.entries(folders)) {
    const packed = spawnSync('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', ...(user ? ['-u', user] : []), service,
      'tar', '-C', folder, '-cf', '-', '.'], { cwd: here, env, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (packed.status !== 0) throw new Error('Could not read the folder of ' + service);
    let count = 0;
    for (const entry of tarEntries(packed.stdout)) {
      count++;
      if (service === 'team-server' && entry.name === './' + support) archive = true;
      // A value in a file name or a link target counts as written too.
      sources.push({ name: service + ': имена файлов', data: Buffer.from(entry.name + '\0' + entry.link) });
      for (const part of readable(service + ':' + entry.name, entry.data)) sources.push(part);
    }
    if (!count) throw new Error('The folder of ' + service + ' is empty');
  }
  if (!archive) throw new Error('The support archive is not in the team core folder');
  const found = [];
  const allowed = new Set();
  for (const [secret, value] of canaries) {
    const forms = [...new Set([value, JSON.stringify(value).slice(1, -1)])].map(form => Buffer.from(form));
    for (const source of sources) {
      if (!forms.some(form => source.data.includes(form))) continue;
      const rule = kept.find(item => item.secret === secret && item.where.test(source.name));
      if (rule) allowed.add(rule.reason);
      else found.push(secret + ' → ' + source.name);
    }
  }
  // A path may itself hold the value: the report never prints one.
  const masked = text => [...canaries.values()].reduce((result, value) => result.replaceAll(value, '[значение]'), text);
  if (found.length) throw new Error('Secret values found: ' + masked([...new Set(found)].join('; ')));
  say(`секреты: ${canaries.size} контрольных значений не найдены в журналах ${services.length} контейнеров, их настройках, ` +
    `базах и журналах служб и в архиве поддержки ядра команды (${sources.length} источников)` +
    (allowed.size ? '; допустимо: ' + [...allowed].join(', ') : ''));
}

function leftovers() {
  const filter = ['--filter', 'label=com.docker.compose.project=flow-stand'];
  return {
    volumes: output('docker', ['volume', 'ls', '-q', ...filter]).trim(),
    containers: output('docker', ['ps', '-aq', ...filter]).trim(),
  };
}
function down() {
  compose('down', '--volumes', '--remove-orphans', '--timeout', '20');
  const left = leftovers();
  if (left.volumes || left.containers) throw new Error('Stand leftovers remain: ' + JSON.stringify(left));
  say('Стенд остановлен: контейнеров и томов flow-stand не осталось');
}

async function up() {
  ensureVm();
  say('Собираю relay, ядро команды, сервис агентов и узлы «Потока»');
  run('pnpm', ['turbo', 'run', 'build', '--filter=@flow/relay', '--filter=@flow/team-server', '--filter=@flow/agent-host',
    '--filter=@flow/n8n-nodes-flow', '--filter=@flow/turbo-cache', '--output-logs=errors-only'], { cwd: root });
  for (const name of ['@flow/relay', '@flow/team-server', '@flow/agent-host', '@flow/turbo-cache']) run('pnpm', ['--filter', name, 'run', 'bundle'], { cwd: root, stdio: 'ignore' });
  // Every start is fresh: new secrets cannot open an old database.
  compose('down', '--volumes', '--remove-orphans', '--timeout', '20');
  const { values, ca, relayCa, cacheCa, core, owner, tls, team } = secrets();
  say('Сертификат стенда для десктопа: ' + trustInProfile(ca));
  say('Сертификат кэша Turborepo: ' + trustInProfile(cacheCa, cacheCaFile));
  const seed = input => run('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'vault', 'node', '/opt/vault.mjs'],
    { input: JSON.stringify(input) });
  compose('up', '--detach', 'vault');
  say('Кладу секреты в tmpfs');
  seed(values);
  compose('up', '--detach', '--build', '--wait', '--wait-timeout', '300', ...base);
  say('Выпускаю ключ n8n для ядра команды');
  const apiKey = n8nApiKey(owner);
  // S5-15: the core pulls the relay as team-core and trusts only the relay's own certificate for it.
  seed({ 'team-server': { uid: uids.team, files: { 'n8n-api': apiKey, 'team-tls.key': tls.key, 'team-tls.crt': tls.cert, ...team,
    'relay-core': core, 'relay-ca.crt': relayCa } } });
  compose('up', '--detach', '--build', '--wait', '--wait-timeout', '300', 'team-server');
  // S5-15: from here on every check runs with the egress counters of the VM.
  const counting = egressStart();
  await check({ ca, relayCa, core });
  await checkTeam(ca);
  await checkAgents(ca, apiKey);
  await checkApprovals(ca, apiKey);
  await checkCache(cacheCa);
  await checkFailures(ca, apiKey);
  await checkAcceptance(ca);
  checkSecrets();
  reportEgress(counting);
  say(`Готово. relay: https://127.0.0.1:${ports.relay}, ядро команды: https://127.0.0.1:${ports.team}. ` +
    'n8n доступен только внутри стенда. Код для устройства: pnpm stand enroll <имя>, адрес в настройках «Режим развёртывания»: ' +
    `https://127.0.0.1:${ports.team}. Кэш Turborepo: https://127.0.0.1:${ports.cache}, сборка с ним: pnpm stand turbo run build. Остановка: pnpm stand down`);
}

const [command, flag, ...rest] = process.argv.slice(2);
try {
  if (command === 'up') await up();
  else if (command === 'check') await check();
  else if (command === 'enroll' && flag) console.log(enrollCode([flag, ...rest].join(' ')));
  // Administrator commands of the team core: devices, revoke <device id>, revoke-codes <name>, run <workflow id>, release <workflow id>, support.
  else if (command === 'team' && ['devices', 'revoke', 'revoke-codes', 'run', 'release', 'support'].includes(flag)) process.stdout.write(teamAdmin(flag, ...rest));
  // Failures of the team server (S5-13) on a stand that is up.
  else if (command === 'failures') await checkFailures();
  // The control scenario of stage 5 without a desktop (S5-15), measured for egress.
  else if (command === 'accept') { const counting = egressStart(); await checkAcceptance(); reportEgress(counting); }
  // A signed test Sentry webhook to the relay; prints the issue id.
  else if (command === 'hook' && flag === 'sentry') console.log(await sentryHook(rest.join(' ') || undefined));
  // Egress counters in the VM: `egress start`, then `egress report` prints JSON and fails on any packet out.
  else if (command === 'egress' && flag === 'start') console.log(JSON.stringify(egressStart()));
  else if (command === 'egress' && flag === 'report') reportEgress();
  // turbo with the stand's cache, e.g. `pnpm stand turbo run build --filter=@flow/desktop...`.
  else if (command === 'turbo' && flag) {
    const result = spawnSync('pnpm', ['turbo', flag, ...rest], { cwd: root, env: turboEnv(), stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  } else if (command === 'down') {
    down();
    if (flag === '--vm') run('colima', ['stop', profile]);
  } else {
    console.error('Использование: pnpm stand up | check | enroll <имя> | team devices|revoke <id>|revoke-codes <имя>|run <процесс>|release <процесс>|support | turbo <аргументы turbo> | failures | accept | hook sentry [заголовок] | egress start|report | down [--vm]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error('Стенд: ' + (error instanceof Error ? error.message : 'неизвестная ошибка'));
  process.exitCode = 1;
}
