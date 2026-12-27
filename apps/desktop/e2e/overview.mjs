import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { choose, chosen } from './support/select.mjs';
import { openTab } from './support/navigate.mjs';

test('live overview pauses admissions, checks operator revisions and tracks two slots, decisions and cancellation', {
  timeout: 164_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-ops-'));
  let app;
  let page;
  const nav = name => page.getByRole('link', { name, exact: true }).first().click();
  const press = name => page.getByRole('button', { name, exact: true }).click();
  const summary = () => page.evaluate(() => window.flow.runs.overview());
  const tile = id => page.locator('article[data-run-id="' + id + '"]');
  const queue = () => page.locator('.queue-lanes [data-status=queued]');
  const errors = [];
  async function open(engine) {
    app = await launch(home, { engine, sentry: engine });
    page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', e => errors.push(e.name));
    await page.locator('h1').waitFor();
  }
  try {
    await open(true);
    await page.getByRole('button', { name: 'Принять', exact: true }).first().waitFor({ timeout: 70_000 });
    const target = await prepareSummary(page);
    await page.evaluate(() => window.flow.settings.set('codex', { slots: 2 }));
    await openTab(page, 'Процессы', 'Прогоны');
    await press('Приостановить очередь');
    await page.locator('.queue-paused').waitFor();
    const initial = await summary();
    assert.equal(initial.paused, true);
    assert.equal(initial.totals.waiting, 1);
    const issue = initial.runs.find(item => item.status === 'waiting');
    assert.equal(issue.title, 'PAY-241');
    assert.ok(issue.card);
    assert.equal(await tile(issue.id).getByText('К решению').getAttribute('href'), '#/inbox?item=' + issue.card);
    const ids = await page.evaluate(async ({ id, version }) => {
      const ids = [];
      for (const priority of [1, 3, 5, 7]) ids.push((await window.flow.runs.start({ workflowId: id, priority, version })).runId);
      return ids;
    }, target);
    await press('Показать остальные');
    assert.deepEqual(await queue().evaluateAll(rows => rows.map(row => row.dataset.runId)), [...ids].reverse());
    const before = (await summary()).runs.find(run => run.id === ids[0]);
    await page.evaluate(id => window.flow.runs.get(id), ids[0]);
    await choose(tile(ids[0]).getByLabel('Приоритет'), '9');
    await page.locator('.queue-lanes [aria-label="В очереди"] article:first-of-type[data-run-id="' + ids[0] + '"]').waitFor();
    await assert.rejects(page.evaluate(id => window.flow.runs.cancel(id), ids[0]));
    await assert.rejects(page.evaluate(item => window.flow.runs.control({ kind: 'cancel', runId: item.id,
      revision: item.revision }), before));
    await assert.rejects(page.evaluate(() => window.flow.runs.control({ kind: 'pause', paused: true,
      revision: 0, mode: 'live' })), /INVALID_REQUEST/);
    await tile(ids[1]).getByText('Отменить прогон').click();
    await tile(ids[1]).getByText('Остановить', { exact: true }).click();
    await tile(ids[1]).waitFor({ state: 'detached' });
    assert.equal((await summary()).totals.queued, 3);
    await choose(page.getByLabel('Фильтр по процессу'), 'sentry-fix');
    assert.equal(await queue().count(), 0);
    await choose(page.getByLabel('Фильтр по процессу'), '');
    await nav('Входящие');
    await openTab(page, 'Процессы', 'Прогоны');
    await queue().nth(2).waitFor();
    assert.equal(await queue().count(), 3);
    assert.equal(await chosen(tile(ids[0]).getByLabel('Приоритет')), '9');
    await page.evaluate(() => {
      const panel = document.querySelector('.queue-lanes');
      const sample = () => {
        if (panel.querySelectorAll('[data-status=running]').length === 2 &&
            panel.querySelectorAll('[data-status=queued]').length === 1) panel.dataset.parallel = 'yes';
      };
      new MutationObserver(sample).observe(panel, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-status'] });
    });
    await press('Возобновить очередь');
    await page.locator('.queue-lanes[data-parallel=yes]').waitFor();
    await page.locator('.queue-lanes [data-status=completed]').nth(2).waitFor({ timeout: 38_000 });
    const finished = await summary();
    assert.deepEqual(finished.totals, { queued: 0, running: 0, completed: 3, waiting: 1, replies: 0, errors: 0 });
    assert.equal(finished.screen, null);
    assert.equal(await page.getByRole('region', { name: 'Завершены' }).locator('h3 span').textContent(), '3');
    await page.setViewportSize({ width: 860, height: 600 });
    assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await tile(issue.id).getByRole('link', { name: 'К решению' }).click();
    await press('Отклонить');
    await openTab(page, 'Процессы', 'Прогоны');
    await until(page, async () => (await window.flow.runs.overview()).totals.waiting === 0);
    await page.locator('.queue-lanes [data-status=waiting]').waitFor({ state: 'detached' });
    await press('Приостановить очередь');
    await page.locator('.queue-paused').waitFor();
    const check = await page.evaluate(() => window.flow.runs.start({ workflowId: 'engine-check' }));
    await tile(check.runId).waitFor();
    if (process.platform === 'darwin') {
      await page.evaluate(id => window.flow.runs.get(id), check.runId);
      await page.close();
      const opened = app.waitForEvent('window');
      await app.evaluate(({ app }) => app.emit('activate'));
      page = await opened;
      await page.locator('h1').waitFor();
      await assert.rejects(page.evaluate(id => window.flow.runs.cancel(id), check.runId));
    }
    await app.close();
    app = undefined;
    await open(false);
    await openTab(page, 'Процессы', 'Прогоны');
    await page.locator('.queue-paused').waitFor();
    await tile(check.runId).waitFor();
    assert.equal(await queue().count(), 1);
    assert.equal((await summary()).totals.queued, 1);
    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
