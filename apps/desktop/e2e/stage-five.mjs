import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { launch } from './support/launch.mjs';

// S5-15: the control scenario of stage 5 with the real desktop against the stand in colima
// (`pnpm stand up`). It needs the stand, so it runs only with FLOW_STAND_ACCEPT=1:
//   FLOW_STAND_ACCEPT=1 node --test e2e/stage-five.mjs
const repository = join(import.meta.dirname, '../../..');
const developerHome = process.env.FLOW_HOME ?? join(repository, '.flow-dev', 'home');
const address = 'https://127.0.0.1:' + (process.env.FLOW_STAND_TEAM_PORT ?? '8788') + '/';
const stand = (...args) => execFileSync('node', [join(repository, 'stand', 'stand.mjs'), ...args],
  { encoding: 'utf8', env: { ...process.env, FLOW_HOME: developerHome }, stdio: ['ignore', 'pipe', 'inherit'] });

// Every process of the desktop (main, renderer, GPU, network service, connectors worker, the local
// n8n) and its sockets: a remote address other than loopback would be a call beyond the stand.
function descendants(pid) {
  const children = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
  return [pid, ...children.flatMap(descendants)];
}
function sockets(pid) {
  const pids = descendants(pid);
  const listed = spawnSync('lsof', ['-a', '-nP', '-i', '-p', pids.join(',')], { encoding: 'utf8' }).stdout.split('\n').slice(1).filter(Boolean);
  return listed.map(line => line.trim().split(/\s+/).slice(8).join(' '));
}
const loopback = /^(?:127\.\d+\.\d+\.\d+|\[::1\]|localhost):\d+$/;
function watch(app) {
  const seen = new Set();
  let samples = 0;
  const take = () => {
    const pid = app.process().pid;
    if (!pid) return;
    samples++;
    for (const name of sockets(pid)) seen.add(name.replace(/:\d+(?=->)/, ':*'));
  };
  take();
  const timer = setInterval(take, 2000);
  return () => {
    clearInterval(timer);
    take();
    const remote = [...seen].filter(name => name.includes('->')).map(name => name.split('->')[1].replace(/ \(.+\)$/, ''));
    return { samples, remote: [...new Set(remote)], beyond: [...new Set(remote.filter(item => !loopback.test(item)))] };
  };
}

async function enroll(page) {
  await page.getByRole('link', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Режим развёртывания', exact: true }).click();
  await page.getByLabel('Адрес сервера').fill(address.slice(0, -1));
  // The same name is the same user on the server: the reopened desktop sees the user's cards.
  await page.getByLabel('Код приглашения').fill(stand('enroll', 'Анна').trim());
  await page.getByRole('button', { name: 'Подключить устройство' }).click();
  await page.getByRole('button', { name: 'Отключить устройство' }).waitFor();
  await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' }).click();
  await page.getByText(/^Подключено · Анна · сервер/).waitFor({ timeout: 30_000 });
  // The switch follows the core's answer, so it turns on once the setting is stored.
  const relay = page.getByRole('switch', { name: 'События relay для личных процессов' });
  await relay.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="События relay для личных процессов"]')?.checked === true);
  assert.equal((await page.evaluate(() => window.flow.team.status())).relayEvents, true);
}

test('stage 5: a published team process runs on the server from a relay hook and a schedule while the desktop is closed',
  { timeout: 900_000, skip: process.env.FLOW_STAND_ACCEPT !== '1' && 'needs the stand: FLOW_STAND_ACCEPT=1 after pnpm stand up' }, async () => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(join(root, 'flow-stagefive-'));
    let app;
    let stop;
    const observed = [];
    try {
      stand('egress', 'start');
      await mkdir(join(home, 'state'), { recursive: true });
      // `pnpm stand up` left the stand's certificate in the developer profile.
      await copyFile(join(developerHome, 'state', 'team-ca.pem'), join(home, 'state', 'team-ca.pem'));
      app = await launch(home, { engine: true });
      stop = watch(app);
      let page = await app.firstWindow();
      page.setDefaultTimeout(30_000);
      await enroll(page);

      // 1–2. «Разбор ошибок» on Sentry issues and «Утренний разбор» on a schedule, both for the team,
      // each tested on recorded data and published through «Входящие».
      await page.getByRole('link', { name: 'Процессы', exact: true }).click();
      await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 90_000 });
      await page.getByRole('button', { name: 'Создать сводку', exact: true }).click();
      await page.getByRole('button', { name: 'Протестировать' }).waitFor();
      const slot = new Date(Math.ceil((Date.now() + 150_000) / 60_000) * 60_000);
      const requested = await page.evaluate(async ({ cron }) => {
        const { workflows } = window.flow;
        const { draft } = await workflows.get('morning-digest');
        const team = (id, name, trigger) => {
          const [source, agent, message] = draft.graph.nodes;
          const nodes = [source, agent, { id: 'approval-1', name: 'Одобрение', type: 'approval', position: [500, 0], parameters: {} },
            { ...message, position: [750, 0] }];
          const connections = Object.fromEntries(nodes.slice(1).map((node, i) => [nodes[i].name,
            { main: [[{ node: node.name, type: 'main', index: 0 }]] }]));
          return { ...draft.graph, id, name, deployment: 'team', trigger, nodes, connections };
        };
        const graphs = [team('error-triage', 'Разбор ошибок', { kind: 'event', source: 'sentry', event: 'issue.created' }),
          team('morning-errors', 'Утренний разбор', { kind: 'schedule', cron, timeZone: 'UTC', catchUp: false })];
        const ids = [];
        for (const graph of graphs) {
          const { revision, digest } = await workflows.saveDraft({ graph, expected: null });
          const target = { id: graph.id, version: { revision, digest } };
          const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
          if (!report.ok) throw new Error('The rehearsal of ' + graph.id + ' failed');
          ids.push((await workflows.requestPublication({ ...target, action: 'publish' })).id);
        }
        return ids;
      }, { cron: `${slot.getUTCMinutes()} ${slot.getUTCHours()} * * *` });
      assert.equal(requested.length, 2);
      await page.evaluate(() => { location.hash = '#/inbox'; });
      for (const name of ['Разбор ошибок', 'Утренний разбор']) {
        const card = page.getByRole('article', { name: 'Публикация · ' + name });
        await card.getByText('Сервер команды · ' + address).waitFor();
        await card.getByRole('button', { name: 'Опубликовать' }).click();
        await page.getByText('Решение принято. Проверьте состояние процесса на схеме.').waitFor().catch(async error => {
          const state = await page.evaluate(async () => ({ alerts: [...document.querySelectorAll('[role=alert]')].map(node => node.textContent),
            cards: (await window.flow.inbox.publications()).map(item => [item.content.workflowId, item.status]) }));
          throw new Error('Publication not approved: ' + JSON.stringify(state), { cause: error });
        });
      }
      await page.waitForFunction(async () => {
        const items = await Promise.all(['error-triage', 'morning-errors'].map(id => window.flow.workflows.get(id)));
        return items.every(item => item.applied?.revision === 1);
      }, null, { timeout: 60_000, polling: 500 });

      // 3. The desktop is closed. The relay gets a Sentry hook and the schedule comes due on the server.
      observed.push(stop());
      await app.close();
      app = undefined;
      const closed = Date.now();
      stand('hook', 'sentry');
      await delay(Math.max(0, slot.getTime() + 45_000 - Date.now()));

      // 4. The desktop is opened again. The QA build keeps the device key in memory only, so the
      // device enrolls again under the same name; the user's two cards wait in «Входящие».
      app = await launch(home, { engine: false });
      stop = watch(app);
      page = await app.firstWindow();
      page.setDefaultTimeout(30_000);
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'Режим развёртывания', exact: true }).click();
      await page.getByRole('button', { name: 'Отключить устройство' }).click();
      await page.getByLabel('Код приглашения').waitFor();
      await enroll(page);
      const waiting = async () => {
        const overview = await window.flow.team.overview();
        return overview?.runs.filter(run => ['error-triage', 'morning-errors'].includes(run.workflowId) && run.phase === 'waiting') ?? [];
      };
      // One read both checks and returns the runs: the overview is briefly null between polls of the server.
      let runs = [];
      for (const deadline = Date.now() + 240_000; new Set(runs.map(run => run.workflowId)).size < 2; await delay(1000)) {
        if (Date.now() > deadline) assert.fail('The two server runs did not reach their cards');
        runs = await page.evaluate(waiting);
      }
      // On a fresh stand each process has exactly the one run the hook and the slot started.
      assert.deepEqual(runs.map(run => run.workflowId).sort(), ['error-triage', 'morning-errors']);
      for (const run of runs) assert.ok(Date.parse(run.createdAt) >= closed, run.workflowId + ' started before the desktop closed');
      assert.ok(Date.parse(runs.find(run => run.workflowId === 'morning-errors').createdAt) >= slot.getTime());

      await page.evaluate(() => { location.hash = '#/inbox'; });
      const triage = page.getByRole('article', { name: 'Сервер команды · Разбор ошибок' });
      await triage.getByText(/PAY-311/).waitFor({ timeout: 60_000 });
      await triage.getByRole('button', { name: 'Одобрить' }).click();
      await page.getByText('Решение отправлено: одобрено.').waitFor();
      const morning = page.getByRole('article', { name: 'Сервер команды · Утренний разбор' });
      await morning.getByText(/Утренний разбор: новых ошибок/).waitFor();
      await morning.getByRole('button', { name: 'Отклонить' }).click();
      await page.getByText(/Решение отправлено: отклонено/).waitFor();

      // Both runs end on the server: the approved one after its draft, kept without sending.
      await page.waitForFunction(async () => {
        const overview = await window.flow.team.overview();
        const mine = overview?.runs.filter(run => ['error-triage', 'morning-errors'].includes(run.workflowId));
        return mine?.length === 2 && mine.every(run => run.phase === 'completed');
      }, null, { timeout: 120_000, polling: 1000 });
      observed.push(stop());
      stop = undefined;

      // Nothing beyond the stand: the desktop talked only to loopback, the stand's networks to nothing outside.
      const egress = JSON.parse(stand('egress', 'report').trim().split('\n').find(line => line.startsWith('{')));
      console.log('S5-15 egress ' + JSON.stringify({ stand: egress.stand, vm: egress.vm,
        desktop: observed.map(item => ({ samples: item.samples, remote: item.remote })) }));
      for (const item of observed) {
        assert.ok(item.samples > 0);
        assert.deepEqual(item.beyond, []);
      }
      assert.equal(egress.stand.external.packets, 0);
    } finally {
      stop?.();
      await app?.close().catch(() => undefined);
      await rm(home, { recursive: true, force: true });
    }
  });
