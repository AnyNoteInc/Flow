import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

test('a rule edited in Processes gates a recorded Sentry issue through Inbox', { timeout: 110_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-rules-'));
  let app;
  try {
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    const button = name => page.getByRole('button', { name, exact: true });
    await button('Принять').first().waitFor({ timeout: 75_000 });
    await button('Следить за PAY-241').click();
    await page.getByRole('link', { name: 'В наблюдениях', exact: true }).waitFor();
    const linked = await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      const [watch] = await window.flow.watches.list({ generation });
      return { watch, run: (await window.flow.runs.list())[0] };
    });
    assert.equal(linked.watch.runId, linked.run.id);
    assert.equal(linked.watch.creator, 'user');
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await button('Правила событий').click();
    await button('Изменить правило').click();
    await page.getByLabel('Приоритет от 0 до 9').fill('7');
    await choose(page.getByLabel('Перед запуском'), 'ask');
    await page.getByLabel('Игнорировать повторы, мин').fill('90');
    await button('Сохранить правило').click();
    await page.getByText('Правило сохранено.', { exact: false }).waitFor();
    await button('Подать тестовую ошибку').click();
    const card = page.getByRole('article', { name: 'Запуск по правилу · sentry-fix' });
    await card.getByText(/Приоритет 7/).waitFor();
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 1);
    await card.getByRole('button', { name: 'Подтвердить действие' }).click();
    const second = await until(page, async () => (await window.flow.runs.list()).find(run => run.event.issue?.shortId === 'PAY-242'));
    assert.equal(second.priority, 7);
    await page.evaluate(async id => { await window.flow.runs.get(id); await window.flow.runs.cancel(id); }, second.id);
    assert.equal((await page.evaluate(() => window.flow.rules.list()))[0].windowMinutes, 90);
    for (const action of ['frequency', 'regression']) {
      assert.equal((await page.evaluate(action => window.flow.connectors.sample({ source: 'sentry', action }), action)).length, 1);
    }
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 2);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
