import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { run, teamCore } from './support/team-core.mjs';

test('the runs tab shows a server run and its slots apart from an empty local queue, and activity counts it',
  { timeout: 120_000 }, async () => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(join(root, 'flow-teamruns-'));
    const serverHome = await mkdtemp(join(root, 'flow-teamcore-'));
    let core;
    let app;
    try {
      // One agent machine with one of two slots busy, as its /v1/status would report.
      core = await teamCore(serverHome, { agents: { status: async () => ({ hosts: 1, online: 1, slots: { busy: 1, total: 2 } }) } });
      await mkdir(join(home, 'state'), { recursive: true });
      await writeFile(join(home, 'state', 'team-ca.pem'), core.cert);
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(30_000);
      const code = core.store.issueCode({ id: core.store.userId('Анна'), name: 'Анна' }, 24);
      const enrolled = await page.evaluate(input => window.flow.team.enroll(input), { server: core.address, code });
      assert.equal(enrolled.enrolled, true);
      await page.evaluate(() => window.flow.team.mode('team'));

      // A run of Anna's team workflow: its agent step ran on the agent machine, n8n still runs it.
      const runId = run(core);
      core.store.claimStep(runId, 'summary');
      core.store.finishStep(runId, 'summary', 'done', 'Две ошибки повторяют сбой оплаты.', 'stand-agent');

      await page.evaluate(() => { location.hash = '#/processes/runs'; });
      const local = page.getByRole('region', { name: 'В работе', exact: true });
      await local.getByText('Нет активных прогонов').waitFor();
      const board = page.getByRole('region', { name: 'Сервер команды', exact: true });
      const slots = board.getByRole('definition').filter({ hasText: '/' });
      await board.getByText('Место исполнения · сервер').waitFor();
      const running = board.getByRole('region', { name: 'В работе · сервер команды' });
      const tile = running.getByRole('article', { name: 'Одобрение на стенде · сервер команды' });
      await tile.getByText('В работе · Сводка агента').waitFor();
      await tile.getByText('Машина агентов · stand-agent').waitFor();
      assert.deepEqual(await slots.allInnerTexts(), ['1 / 2', '1 / 2']);
      await board.getByText('На связи · 1 из 1').waitFor();

      // n8n finished the execution: the run moves to the finished lane and into the day's totals.
      assert.equal(core.store.setPhase(runId, 'completed'), true);
      const ended = board.getByRole('region', { name: 'Завершены · сервер команды' });
      await ended.getByRole('article', { name: 'Одобрение на стенде · сервер команды' }).getByText('Завершён · Сводка агента').waitFor();
      assert.equal(await running.getByRole('article').count(), 0);
      await local.getByText('Нет активных прогонов').waitFor();

      await page.evaluate(() => { location.hash = '#/activity'; });
      const activity = page.getByRole('region', { name: 'Сервер команды · активность' });
      await activity.getByRole('row', { name: /Одобрение на стенде/ }).waitFor();
      assert.deepEqual(await activity.getByRole('row', { name: /Одобрение на стенде/ }).getByRole('cell').allInnerTexts(), ['1', '1', '0']);
      assert.equal(JSON.stringify(await page.evaluate(() => window.flow.team.overview())).includes('flt_'), false);
    } finally {
      await app?.close().catch(() => undefined);
      await core?.server.close().catch(() => undefined);
      core?.store.close();
      await rm(home, { recursive: true, force: true });
      await rm(serverHome, { recursive: true, force: true });
    }
  });
