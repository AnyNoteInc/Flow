import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { choose } from './support/select.mjs';
import { openTab } from './support/navigate.mjs';
import { createSummary, more, saved, tile } from './support/workflow.mjs';

test('a schedule appears only after approval, pauses across restarts and disappears on deactivation', { timeout: 165_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-schedule-'));
  let app, page;
  const button = name => page.getByRole('button', { name, exact: true });
  const link = name => page.getByRole('link', { name, exact: true });
  const plans = () => page.evaluate(() => window.flow.schedules.list());
  const start = async () => {
    app = await launch(home, { engine: true });
    page = await app.firstWindow();
    page.setDefaultTimeout(16_000);
    await link('Процессы').click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 72_000 });
  };
  try {
    await start();
    await openTab(page, 'Процессы', 'Расписание');
    await page.getByText(/Расписаний пока нет/).waitFor();
    await link('Открыть процессы').click();
    await createSummary(page);
    await tile(page, 'Запуск').click();
    const panel = page.getByRole('complementary', { name: 'Запуск' });
    await choose(panel.getByLabel('Как запускать'), 'schedule');
    await choose(panel.getByLabel('Как часто'), 'custom');
    await panel.getByLabel('Выражение cron').fill('0* 9 * * *');
    await panel.getByText(/Таких дат нет/).waitFor();
    await panel.getByLabel('Выражение cron').fill('0 9 31 2 *');
    await panel.getByText(/Таких дат нет/).waitFor();
    // The core refuses a schedule that never comes, and the page says why it is not saved.
    await page.getByText(/Черновик не сохранён\. Возможно, у расписания/).waitFor();
    await choose(panel.getByLabel('Как часто'), 'weekdays');
    await panel.getByLabel('Время').fill('08:30');
    await panel.getByLabel('Время').fill('09:00');
    await choose(panel.getByLabel('Часовой пояс'), 'Europe/Moscow');
    await panel.locator('.step-result li').nth(2).waitFor();
    assert.equal(await panel.locator('.step-result li').count(), 3);
    await saved(page);
    assert.deepEqual(await plans(), []);
    await button('Проверить').click();
    await button('Опубликовать').waitFor({ timeout: 80_000 });
    await button('Опубликовать').click();
    await page.locator('.publication').getByText(/По будням в 09:00 · Europe\/Moscow/).waitFor();
    assert.deepEqual(await plans(), []);
    await button('Опубликовать').click();
    await page.getByText(/Решение принято/).waitFor();
    await openTab(page, 'Процессы', 'Расписание');
    await button('Неделя').click();
    await page.locator('.timeline svg line').first().waitFor({ state: 'attached' });
    const [current] = await plans();
    assert.equal(current.version.revision, 2);
    assert.equal(current.available, true);
    assert.ok(current.next.length > 2);
    assert.equal(current.trigger.timeZone, 'Europe/Moscow');
    for (const width of [1360, 860]) {
      await page.setViewportSize({ width, height: 740 });
      assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    }
    await button('Пауза').click();
    await button('Возобновить').waitFor();
    await app.close();
    app = undefined;
    await start();
    await openTab(page, 'Процессы', 'Расписание');
    await button('Возобновить').waitFor();
    assert.equal((await plans())[0].enabled, false);
    await button('Возобновить').click();
    await button('Пауза').waitFor();
    await link('Изменить время').click();
    await page.getByRole('complementary', { name: 'Запуск' }).getByLabel('Время').waitFor();
    await more(page, 'Снять с публикации');
    await button('Снять с публикации').click();
    await page.getByText(/Решение принято/).waitFor();
    assert.deepEqual(await plans(), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
