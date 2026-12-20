import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { card, teamCore } from './support/team-core.mjs';

// S5-13: the team server fails while a card waits. A decision is never lost and never taken
// twice, and the person's own processes in «Соло» keep running on the local engine.
test('keeps a team decision through an n8n outage and a server restart while personal runs go on',
  { timeout: 300_000 }, async () => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(join(root, 'flow-teamfail-'));
    const serverHome = await mkdtemp(join(root, 'flow-teamcore-'));
    let n8n = 'waiting';
    const decided = [];
    let core;
    let app;
    try {
      core = await teamCore(serverHome, {
        execution: async () => { if (n8n === 'down') throw new Error('n8n is out'); return n8n; },
        logger: { log: (_level, event) => { if (event === 'team.inbox.decided') decided.push(event); } },
      });
      await mkdir(join(home, 'state'), { recursive: true });
      await writeFile(join(home, 'state', 'team-ca.pem'), core.cert);
      app = await launch(home, { engine: true });
      const page = await app.firstWindow();
      page.setDefaultTimeout(20_000);

      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'Режим развёртывания', exact: true }).click();
      await page.getByLabel('Адрес сервера').fill(core.address.slice(0, -1));
      await page.getByLabel('Код приглашения').fill(core.store.issueCode({ id: core.store.userId('Анна'), name: 'Анна' }, 24));
      await page.getByRole('button', { name: 'Подключить устройство' }).click();
      await page.getByRole('button', { name: 'Отключить устройство' }).waitFor();
      await page.getByRole('group', { name: 'Режим' }).getByRole('button', { name: 'Команда' }).click();
      await page.getByText('Подключено · Анна · сервер 0.1.0').waitFor();

      const created = card(core);
      await page.evaluate(() => { location.hash = '#/inbox'; });
      const article = page.getByRole('article', { name: 'Сервер команды · Одобрение на стенде' });
      await article.getByText('Две ошибки повторяют сбой оплаты.').waitFor();
      const refused = article.getByRole('alert').filter({ hasText: 'Нет связи с сервером команды. Решение не отправлено.' });

      // n8n behind the core is out: the core refuses the decision instead of storing it blind.
      n8n = 'down';
      await article.getByRole('button', { name: 'Одобрить' }).click();
      await refused.waitFor();
      assert.equal(core.store.inbox.get(created.id)?.status, 'pending');
      assert.equal(core.store.inbox.get(created.id)?.version, 1);

      // The server itself goes away: the decision is not sent, the card stays as it was.
      await core.server.close();
      const banner = page.getByRole('alert').filter({ hasText: 'Сервер команды недоступен' });
      await banner.getByText('Личные процессы продолжают работать').waitFor({ timeout: 30_000 });
      const decision = { server: core.store.server, decision: { id: created.id, version: 1, digest: created.digest, decision: 'approve' } };
      assert.deepEqual(await page.evaluate(input => window.flow.team.decide(input), decision), { ok: false, reason: 'unreachable' });
      assert.equal(core.store.inbox.get(created.id)?.status, 'pending');
      assert.equal(decided.length, 0);

      // A personal process runs on the local engine meanwhile.
      await page.getByRole('link', { name: 'Процессы', exact: true }).click();
      await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 90_000 });
      const runId = await page.evaluate(async () => (await window.flow.runs.start({ workflowId: 'engine-check' })).runId);
      await page.waitForFunction(async id => (await window.flow.runs.get(id))?.status === 'completed', runId, { timeout: 90_000, polling: 500 });

      // The server comes back on the same address with its database: the decision goes through once.
      n8n = 'waiting';
      await core.restart();
      // The desktop checks every 15 s while the server is away.
      await banner.waitFor({ state: 'detached', timeout: 30_000 });
      await page.evaluate(() => { location.hash = '#/inbox'; });
      await article.getByRole('button', { name: 'Одобрить' }).click();
      await page.getByText('Решение отправлено: одобрено.').waitFor();
      assert.equal(core.store.inbox.get(created.id)?.status, 'approved');
      assert.equal(core.store.inbox.get(created.id)?.version, 2);
      assert.equal(decided.length, 1);
      assert.equal(await article.getByRole('button', { name: 'Одобрить' }).count(), 0);
      // Sent again from the API with the version it had, it is refused as stale, not applied twice.
      assert.deepEqual(await page.evaluate(input => window.flow.team.decide(input), decision), { ok: false, reason: 'stale' });
      assert.equal(decided.length, 1);
    } finally {
      await app?.close().catch(() => undefined);
      await core?.server.close().catch(() => undefined);
      core?.store.close();
      await rm(home, { recursive: true, force: true });
      await rm(serverHome, { recursive: true, force: true });
    }
  });
