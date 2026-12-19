#!/usr/bin/env node
// Local team-mode stand (S5-03): `pnpm stand up | check | down [--vm]`.
// Runs in its own colima profile on 127.0.0.1 with test data only. Images come from
// versions.json. Secrets are generated here, kept in memory and written only into
// the vault's tmpfs volume, so every `up` starts a fresh stand.
// TODO(open-question-8): the real server replaces colima, the self-signed certificate and file secrets.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const profile = process.env.FLOW_STAND_PROFILE ?? 'flow-stand';
const context = 'colima-' + profile;
const ports = { relay: Number(process.env.FLOW_STAND_RELAY_PORT ?? 8787) };
const versions = JSON.parse(readFileSync(join(root, 'versions.json'), 'utf8'));
const env = {
  ...process.env, DOCKER_CONTEXT: context,
  FLOW_N8N_IMAGE: versions.images.n8n, FLOW_REDIS_IMAGE: versions.images.redis,
  FLOW_POSTGRES_IMAGE: versions.images.postgres, FLOW_NODE_IMAGE: versions.images.node,
  FLOW_STAND_RELAY_PORT: String(ports.relay),
};
// The uids the images run as: n8n is node (1000), the alpine postgres and redis images use 70 and 999.
const uids = { n8n: 1000, postgres: 70, redis: 999, relay: 10001 };

const say = message => console.log('· ' + message);
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: here, env, stdio: options.input ? ['pipe', 'inherit', 'inherit'] : 'inherit', ...options });
  if (result.status !== 0) throw new Error(command + ' ' + args[0] + ' failed');
  return result;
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
function certificate() {
  const pem = output('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '7']);
  const block = kind => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))?.[0];
  const key = block('PRIVATE KEY');
  const cert = block('CERTIFICATE');
  if (!key || !cert) throw new Error('Certificate generation failed');
  return { key, cert };
}
function secrets() {
  const db = token();
  const redis = token();
  const tls = certificate();
  // n8n gets its own Redis user limited to the BullMQ keys, without administrative commands.
  // The ACL file keeps only the password hash; the plain password is for the health check.
  const hash = createHash('sha256').update(redis).digest('hex');
  const acl = `user default off\nuser n8n on #${hash} ~bull:* ~n8n:* &* +@all -@dangerous +info +client|setname +client|getname\n`;
  const values = {
    postgres: { uid: uids.postgres, files: { 'admin-password': token(), 'n8n-password': db } },
    redis: { uid: uids.redis, files: { password: redis, 'users.acl': acl } },
    n8n: { uid: uids.n8n, files: { 'db-password': db, 'redis-password': redis, 'encryption-key': token() } },
    relay: { uid: uids.relay, files: { 'relay-sentry': token(), 'relay-gitlab': token(), 'relay-jira': token(),
      'relay-core': token(), 'relay-tls.key': tls.key, 'relay-tls.crt': tls.cert } },
  };
  return { values, ca: tls.cert, core: values.relay.files['relay-core'] };
}

function relayCall(path, ca, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: ports.relay, path, method, ca, headers, timeout: 10_000 }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('Relay timeout')));
    req.end(body);
  });
}
async function check({ ca, core } = {}) {
  const nonce = randomUUID();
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
  if (ca) {
    const health = await relayCall('/v1/health', ca);
    if (health.status !== 200) throw new Error('Relay health answered ' + health.status);
    const forged = await relayCall('/hooks/sentry', ca, { method: 'POST', body: '{}',
      headers: { 'content-type': 'application/json', 'sentry-hook-resource': 'issue', 'sentry-hook-signature': '0'.repeat(64) } });
    if (forged.status !== 401) throw new Error('Relay accepted an unsigned hook: ' + forged.status);
    const pull = await relayCall('/v1/pull', ca, { method: 'POST',
      body: JSON.stringify({ protocol: 1, consumer: 'team-core', after: 0, limit: 1, waitSeconds: 0 }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + core } });
    if (pull.status !== 200) throw new Error('Relay pull answered ' + pull.status);
    say('relay: TLS на 127.0.0.1, неподписанный хук отклонён, потребитель team-core авторизован');
  }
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
  say('Собираю relay');
  run('pnpm', ['turbo', 'run', 'build', '--filter=@flow/relay', '--output-logs=errors-only'], { cwd: root });
  run('pnpm', ['--filter', '@flow/relay', 'run', 'bundle'], { cwd: root, stdio: 'ignore' });
  // Every start is fresh: new secrets cannot open an old database.
  compose('down', '--volumes', '--remove-orphans', '--timeout', '20');
  const { values, ca, core } = secrets();
  compose('up', '--detach', 'vault');
  say('Кладу секреты в tmpfs');
  run('docker', ['compose', '-f', join(here, 'compose.yaml'), 'exec', '-T', 'vault', 'node', '/opt/vault.mjs'],
    { input: JSON.stringify(values) });
  compose('up', '--detach', '--build', '--wait', '--wait-timeout', '300');
  await check({ ca, core });
  say(`Готово. relay: https://127.0.0.1:${ports.relay}, n8n доступен только внутри стенда. Остановка: pnpm stand down`);
}

const [command, flag] = process.argv.slice(2);
try {
  if (command === 'up') await up();
  else if (command === 'check') await check();
  else if (command === 'down') {
    down();
    if (flag === '--vm') run('colima', ['stop', profile]);
  } else {
    console.error('Использование: pnpm stand up | check | down [--vm]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error('Стенд: ' + (error instanceof Error ? error.message : 'неизвестная ошибка'));
  process.exitCode = 1;
}
