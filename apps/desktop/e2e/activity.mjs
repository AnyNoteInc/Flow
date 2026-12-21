import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

test('opens a calendar decision, its run and exact session line, then restores only history after a confirmed test reset', {
  timeout: 155_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-calendar-'));
  let app, page, day;
  const errors = [];
  const nav = name => page.getByRole('link', { name, exact: true }).first().click();
  const press = name => page.getByRole('button', { name, exact: true }).click();
  const current = () => page.locator('.activity-days [data-date="' + day + '"]');
  const event = () => page.locator('.activity-detail [data-kind=approve]');
  const summary = () => page.evaluate(date => window.flow.activity.query({ from: date, to: date, who: 'all' }), day);
  async function open(first = false) {
    app = await launch(home, { engine: first, sentry: first });
    page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.name));
    page.setDefaultTimeout(15_000);
    await page.locator('h1').waitFor();
  }
  try {
    await open(true);
    await page.getByRole('button', { name: 'Принять', exact: true }).first().waitFor({ timeout: 75_000 });
    const [item] = await page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    await nav('Активность');
    await page.locator('.activity-calendar').waitFor();
    await page.evaluate(item => window.flow.inbox.decide({ id: item.id, digest: item.digest,
      version: item.version, decision: 'approve' }), item);
    await until(page, async id => (await window.flow.runs.get(id)).status === 'completed', item.runId, 42_000);
    await page.getByText('MR · 1', { exact: true }).waitFor();
    day = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'));
    const report = await summary();
    assert.equal(report.totals.approve, 1);
    assert.equal(report.totals.completed, 1);
    assert.equal(report.totals.mr, 1);
    assert.equal(report.totals.draft, 1);
    assert.equal(report.totals.tokens, null);
    assert.equal(report.totals.sent, 0);
    assert.ok(report.totals.waitMs > 0);
    assert.ok([365, 366].includes(await page.locator('.activity-days button').count()));
    assert.equal(await page.locator('.weekly-grid button').count(), 168);
    await press('Я');
    await current().waitFor();
    const human = await page.evaluate(date => window.flow.activity.day({ who: 'me', date }), day);
    assert.equal(human.items.filter(row => row.kind === 'approve').length, 1);
    const decision = human.items.find(row => row.kind === 'approve');
    assert.equal(decision.itemId, item.id);
    assert.equal(decision.runId, item.runId);
    assert.ok(decision.log);
    await current().click();
    await event().getByRole('link', { name: 'Решение' }).click();
    await page.getByRole('article', { name: 'Повторная оплата' }).waitFor();
    assert.equal(new URL(page.url()).hash, '#/inbox?item=' + item.id);
    await nav('Активность');
    await current().focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await event().getByRole('link', { name: 'Прогон' }).click();
    assert.equal(new URL(page.url()).hash, '#/processes?run=' + item.runId);
    await nav('Активность');
    const hour = new Date(decision.at).getHours();
    const cell = () => page.locator('.weekly-grid [data-date="' + day + '"][data-hour="' + hour + '"]');
    await cell().click();
    await event().getByRole('link', { name: 'Строка журнала' }).click();
    await page.locator('.log-book li').getByText('Одобрено', { exact: true }).waitFor();
    assert.equal(await page.locator('.log-book li').count(), 1);
    assert.equal(new URL(page.url()).hash, '#/logs?session=' + decision.log.session + '&seq=' + decision.log.seq);
    await nav('Активность');
    await press('Агенты');
    await choose(page.getByLabel('Разбивка', { exact: true }), 'agent');
    await page.getByRole('rowheader', { name: 'Ревьюер' }).waitFor();
    for (const group of ['channel', 'repo', 'process']) {
      await choose(page.getByLabel('Разбивка', { exact: true }), group);
      await page.locator('.activity-breakdown tbody').waitFor();
    }
    await page.setViewportSize({ width: 860, height: 600 });
    assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth));
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    const closed = app.waitForEvent('close', { timeout: 35_000 });
    await page.evaluate(() => window.flow.settings.reset());
    await closed;
    app = undefined;
    await open();
    await nav('Активность');
    await page.getByText(/Восстановлено из журналов/).waitFor();
    const after = await summary();
    assert.deepEqual(after.totals, report.totals);
    assert.equal(after.recovered, report.totals.count);
    await current().click();
    await event().getByText('Из журнала', { exact: true }).waitFor();
    assert.equal(await event().getByRole('link').count(), 1);
    assert.equal(await event().getByRole('link').innerText(), 'Строка журнала');
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
    assert.deepEqual(await page.evaluate(() => window.flow.inbox.list()), []);
    await assert.rejects(page.evaluate(id => window.flow.runs.get(id), item.runId));
    await app.close();
    app = undefined;
    await open();
    assert.deepEqual((await summary()).totals, report.totals);
    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
