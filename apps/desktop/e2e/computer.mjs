import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch as launchDesktop } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

test('reports simulated Computer Use changes without restarting or changing OS grants', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-computer-'));
  let desktop;
  try {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(7000);
    await openTab(page, 'Расширения', 'Подключения');
    const status = await page.evaluate(() => window.flow.computerUse.status());
    assert.equal(status.simulated, true);
    await assert.rejects(page.evaluate(() => window.flow.computerUse.install({ path: 'other' })), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.computerUse.openSettings('screen')));
    if (status.platformSupported) {
      assert.equal(status.reason, 'missing');
      await page.getByText(/Ограниченный режим · Установите Computer Use/).waitFor();
      await page.getByRole('button', { name: 'Проверить установку на записи' }).click();
      await page.getByText(/Проверки Computer Use пройдены/).waitFor();
      assert.equal((await page.evaluate(() => window.flow.computerUse.status())).mcpReady, true);
      // An address of the earlier menu still opens, now with the chat.
      await page.evaluate(() => { location.hash = '#/browser'; });
      await page.getByRole('heading', { name: 'Обзор', level: 1 }).waitFor();
      await page.evaluate(() => { location.hash = '#/connections'; });
      await page.getByText(/Проверки Computer Use пройдены/).waitFor();
    } else {
      assert.equal(status.reason, 'unsupported');
      await page.getByText(/Платформа без Computer Use/).waitFor();
    }
    await page.getByRole('button', { name: 'Выйти' }).click();
    await page.getByText(/Ограниченный режим · Войдите через ChatGPT/).waitFor();
    await assert.rejects(page.evaluate(() => window.flow.computerUse.install()));
    await page.getByRole('button', { name: 'Обновить статус' }).click();
    await page.getByRole('button', { name: 'Подключить запись' }).waitFor();
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
