import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { choose } from './support/select.mjs';
import { openTab } from './support/navigate.mjs';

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
    await button('Создать сводку').click();
    await button('Протестировать').waitFor();
    await openTab(page, 'Процессы', 'Расписание');
    await button('Настроить расписание').click();
    await page.getByLabel('Выражение cron').fill('0* 9 * * *');
    await page.getByText(/Нет подходящих дат/).waitFor();
    assert.equal(await button('Сохранить привязку').isDisabled(), true);
    await page.getByLabel('Выражение cron').fill('0 9 * * 1-5');
    await choose(page.getByLabel('Часовой пояс'), 'Europe/Moscow');
    await page.locator('.trigger-next span').nth(2).waitFor();
    assert.equal(await page.locator('.trigger-next span').count(), 3);
    await button('Сохранить привязку').click();
    await page.getByText(/billing-api · Версия 2/).waitFor();
    assert.deepEqual(await plans(), []);
    await button('Протестировать').click();
    await button('На согласование').waitFor({ timeout: 80_000 });
    await button('На согласование').click();
    await page.getByText(/0 9 \* \* 1-5 · Europe\/Moscow/).waitFor();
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
    await link('Открыть схему · Версия 2').click();
    await button('Запросить снятие').click();
    await button('Снять с публикации').click();
    await page.getByText(/Решение принято/).waitFor();
    assert.deepEqual(await plans(), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
