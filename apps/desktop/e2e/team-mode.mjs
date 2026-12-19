import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { graphDigest } from '@flow/config';
import { openTeamStore } from '@flow/db';
import { connectSteps, workflowDocument } from '@flow/shared';
import { publications, sealer, startTeamServer, teamInbox } from '@flow/team-server';
import { launch } from './support/launch.mjs';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
const origin = 'http://n8n-main:5678';
const seal = sealer('s'.repeat(48));

function certificate() {
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const block = kind => pem.match(new RegExp(`-----BEGIN ${kind}-----[\\s\\S]+?-----END ${kind}-----\\n`))[0];
  return { key: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}
function graph() {
  const nodes = [
    { id: 'summary', name: 'Сводка агента', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Сгруппируй тестовые ошибки.' } },
    { id: 'approval-1', name: 'Одобрение 1', type: 'approval', position: [250, 0], parameters: {} },
  ];
  return workflowDocument.parse({ schemaVersion: 1, id: 'stand-approval', name: 'Одобрение на стенде', project: 'billing',
    deployment: 'team', trigger: { kind: 'manual' }, nodes, connections: connectSteps(nodes) });
}
// A team core on 127.0.0.1 with a fresh self-signed certificate; n8n is not needed for a card and a decision.
async function teamCore(folder) {
  await mkdir(join(folder, 'state'), { mode: 0o700 });
  const tls = certificate();
  await writeFile(join(folder, 'team.crt'), tls.cert);
  await writeFile(join(folder, 'team.key'), tls.key, { mode: 0o600 });
  const store = openTeamStore(join(folder, 'state', 'team.db'), { migrationsFolder: migrations });
  const logger = { log() {} };
  const inbox = teamInbox({ store, sealer: seal, origin, logger, transport: async () => new Response(null, { status: 503 }),
    execution: async () => 'waiting' });
  const server = await startTeamServer({ config: { listen: { host: '127.0.0.1', port: 0 },
    tls: { cert: join(folder, 'team.crt'), key: join(folder, 'team.key') }, enrollmentHours: 24,
    n8n: { origin, apiKey: '${secret:n8n-api}' } }, store, logger, version: '0.1.0', inbox,
    publications: publications({ store, home: folder, engine: {
      install: async input => ({ id: 'n' + input.revision, path: 'p', name: input.graph.id }),
      active: async () => true, activate: async () => {}, clear: async () => {} } }) });
  return { store, inbox, server, cert: tls.cert, address: 'https://127.0.0.1:' + server.port + '/' };
}
function card(core) {
  const { store } = core;
  const document = graph();
  const [device] = store.devices();
  store.savePublication({ version: { revision: 1, digest: graphDigest(document), graph: document }, action: 'publish', stage: 'applied',
    card: { id: randomUUID(), digest: 'c'.repeat(64) }, engineId: 'wf-approval', deviceId: device.id, owner: store.userId('Анна') });
  const runId = randomUUID();
  store.addRun({ runId, workflowId: 'stand-approval', revision: 1, engineId: 'wf-approval' });
  store.bindRun(runId, '41');
  const created = store.inbox.create({ runId, nodeId: 'approval-1', title: 'Одобрение на стенде',
    content: { kind: 'report', workflow: 'stand-approval', step: 'Сводка агента', report: 'Две ошибки повторяют сбой оплаты.' },
    resumeCipher: seal.seal(origin + '/webhook-waiting/41?signature=' + 'e'.repeat(64), runId) });
  core.inbox.changed();
  return created;
}
async function files(folder) {
  const found = [];
  for (const name of await readdir(folder, { recursive: true })) {
    const path = join(folder, name);
    if ((await stat(path)).isFile()) found.push(path);
  }
  return found;
}

test('enrolls the desktop through settings, decides a team card and shows when the server is gone',
  { timeout: 180_000 }, async () => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(join(root, 'flow-teammode-'));
    const serverHome = await mkdtemp(join(root, 'flow-teamcore-'));
    let core;
    let app;
    try {
      core = await teamCore(serverHome);
      await mkdir(join(home, 'state'), { recursive: true });
      // `pnpm stand up` puts the stand's certificate here; the person never chooses it.
      await writeFile(join(home, 'state', 'team-ca.pem'), core.cert);
      app = await launch(home);
      let page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'Режим развёртывания', exact: true }).click();
      const modes = page.getByRole('group', { name: 'Режим' });
      assert.equal(await modes.getByRole('button', { name: 'Соло' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await modes.getByRole('button', { name: 'Команда' }).isDisabled(), true);

      await page.getByLabel('Адрес сервера').fill(core.address.slice(0, -1));
      await page.getByLabel('Код приглашения').fill('ABCD-EFGH-JKMN-PQRS');
      await page.getByRole('button', { name: 'Подключить устройство' }).click();
      await page.getByText('Код приглашения не подошёл').waitFor();
      const code = core.store.issueCode({ id: core.store.userId('Анна'), name: 'Анна' }, 24);
      await page.getByLabel('Код приглашения').fill(code.toLowerCase());
      await page.getByRole('button', { name: 'Подключить устройство' }).click();
      await page.getByRole('button', { name: 'Отключить устройство' }).waitFor();
      assert.equal(core.store.devices().length, 1);

      await modes.getByRole('button', { name: 'Команда' }).click();
      await page.getByText('Подключено · Анна · сервер 0.1.0').waitFor();
      const view = await page.evaluate(() => window.flow.team.status());
      assert.equal(JSON.stringify(view).includes('flt_'), false);

      const created = card(core);
      await page.evaluate(() => { location.hash = '#/inbox'; });
      const article = page.getByRole('article', { name: 'Сервер команды · Одобрение на стенде' });
      await article.getByText('Две ошибки повторяют сбой оплаты.').waitFor();
      await article.getByText('Отчёт агента').waitFor();
      await article.getByRole('button', { name: 'Одобрить' }).click();
      await page.getByText('Решение отправлено: одобрено.').waitFor();
      assert.equal(core.store.inbox.get(created.id)?.status, 'approved');

      // The server goes away: a banner says what stops working, personal processes stay.
      await core.server.close();
      const banner = page.getByRole('alert').filter({ hasText: 'Сервер команды недоступен' });
      await banner.getByText('Нет связи с сервером команды.').waitFor();
      await banner.getByText('Личные процессы продолжают работать').waitFor();

      // The choice survives a restart. The QA build keeps the device key only in memory,
      // so after the restart the server is told no key and the banner asks to enroll again.
      await app.close();
      app = undefined;
      app = await launch(home);
      page = await app.firstWindow();
      page.setDefaultTimeout(20_000);
      const again = page.getByRole('alert').filter({ hasText: 'Сервер команды недоступен' });
      await again.getByText('Подключите устройство заново').waitFor();
      await again.getByRole('link', { name: 'Режим развёртывания' }).click();
      assert.equal(await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' })
        .getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: 'Отключить устройство' }).click();
      await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' }).and(page.locator('[disabled]')).waitFor();
      await again.waitFor({ state: 'detached' });
      await app.close();
      app = undefined;

      // The device token never lands in the profile.
      for (const path of await files(home)) {
        assert.doesNotMatch((await readFile(path)).toString('latin1'), /flt_[A-Za-z0-9_-]{43}/, path);
      }
    } finally {
      await app?.close().catch(() => undefined);
      await core?.server.close().catch(() => undefined);
      core?.store.close();
      await rm(home, { recursive: true, force: true });
      await rm(serverHome, { recursive: true, force: true });
    }
  });
