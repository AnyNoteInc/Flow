import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { _electron as electron } from 'playwright';

test('reports simulated Computer Use changes without restarting or changing OS grants', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-computer-'));
  let desktop;
  try {
    desktop = await electron.launch({
      args: ['.'], chromiumSandbox: true, env: { ...process.env, FLOW_HOME: home, FLOW_CODEX_MODE: 'replay' },
    });
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(7000);
    await page.getByRole('link', { name: 'Подключения', exact: true }).click();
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
      await page.getByRole('link', { name: 'Браузер', exact: true }).click();
      await page.getByText(/Проверки Computer Use пройдены/).waitFor();
      await page.getByRole('link', { name: 'Настроить подключение Codex' }).click();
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
