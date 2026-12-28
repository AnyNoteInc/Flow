import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';

test('PAY-241 and a versioned graph share capacity, queued work rechecks priority and waiting frees a slot', {
  timeout: 170_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-share-'));
  let app;
  try {
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(17_000);
    await page.getByRole('button', { name: 'Принять', exact: true }).first().waitFor({ timeout: 72_000 });
    const target = await prepareSummary(page);
    await page.evaluate(() => window.flow.settings.set('codex', { slots: 2 }));
    const initial = await page.evaluate(async ({ id, version }) => {
      const { runs } = window.flow;
      const ids = [];
      const statuses = [];
      window.flow.on('runs.changed', run => statuses.push({ id: run.id, status: run.status }));
      const [issue] = await window.flow.inbox.list({ status: 'pending' });
      await window.flow.inbox.decide({ id: issue.id, version: issue.version, digest: issue.digest,
        decision: 'return', patch: 'Проверь повторную оплату ещё раз.' });
      for (const priority of [1, 2, 8]) {
        ids.push((await runs.start({ workflowId: id, priority, version })).runId);
      }
      const snapshot = await Promise.all([issue.runId, ...ids].map(run => runs.get(run)));
      const occupied = (await runs.list()).filter(r => r.status === 'running').length;
      if (occupied !== 2 || !statuses.some(item => item.id === ids[1] && item.status === 'queued')) throw new Error('Unexpected admission');
      return { ids: [issue.runId, ...ids], states: snapshot.map(item => item.status) };
    }, target);
    assert.deepEqual(initial.states, ['running', 'running', 'queued', 'queued']);
    const details = await until(page, async ids => {
      const all = await Promise.all(ids.map(id => window.flow.runs.get(id)));
      return all[0].status === 'waiting' && all.slice(1).every(run => run.status === 'completed') ? all : null;
    }, initial.ids);
    assert.equal(details[0].event.issue.shortId, 'PAY-241');
    assert.ok(Date.parse(details[3].startedAt) <= Date.parse(details[2].startedAt));
    assert.ok(details.slice(1).every(run => run.version.digest === target.version.digest));
    const threads = details.flatMap(run => run.steps.flatMap(step => step.threadId ? [step.threadId] : []));
    assert.ok(threads.length >= 5);
    assert.equal(threads.length, new Set(threads).size);
    await page.evaluate(async id => { await window.flow.runs.get(id); await window.flow.runs.cancel(id); }, initial.ids[0]);
    assert.equal((await page.evaluate(id => window.flow.runs.get(id), initial.ids[0])).status, 'cancelled');

    await page.getByRole('button', { name: 'Изменить с Codex' }).click();
    await page.getByRole('button', { name: 'Запросить запуск через Codex' }).click();
    await page.getByRole('link', { name: 'Решение во «Входящих»' }).click();
    const card = page.getByRole('article', { name: 'Запуск процесса · morning-digest' });
    await card.getByText('Разовая сводка для billing-api', { exact: true }).waitFor();
    await card.getByText('Входные данные').click();
    assert.match(await card.locator('pre').innerText(), /"source": "manual"/);
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 4);
    await card.getByRole('button', { name: 'Подтвердить действие' }).click();
    await until(page, async () => (await window.flow.runs.list())
      .some(item => item.event.title === 'Разовая сводка для billing-api' && item.status === 'completed'));
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
