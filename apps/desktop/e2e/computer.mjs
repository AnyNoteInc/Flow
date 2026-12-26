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
    await openTab(page, 'Расширения', 'Codex');
    const status = await page.evaluate(() => window.flow.computerUse.status());
    assert.equal(status.simulated, true);
    assert.equal(status.reason, 'app');
    await assert.rejects(page.evaluate(() => window.flow.computerUse.setApp({ app: 'не программа', policy: 'look' })), /INVALID_REQUEST/);
    // The training profile opens no settings of macOS: the call does nothing.
    assert.equal(await page.evaluate(() => window.flow.computerUse.openSettings('screen')), null);
    const card = page.locator('.computer-card');
    await card.getByText('Недоступно', { exact: true }).waitFor();
    await card.getByRole('button', { name: 'Проверить' }).click();
    await card.getByText('Готово', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.computerUse.status())).reason, 'ready');
    // An address of the earlier menu still opens, now with the chat.
    await page.evaluate(() => { location.hash = '#/browser'; });
    await page.getByRole('heading', { name: 'Чат', level: 1 }).waitFor();
    await page.evaluate(() => { location.hash = '#/connections'; });
    await card.getByText('Готово', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Выйти' }).click();
    await card.getByText('Недоступно', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.computerUse.status())).reason, 'signedOut');
    assert.equal(await card.getByRole('button', { name: 'Проверить' }).count(), 0);
    await page.getByRole('button', { name: 'Подключить запись' }).waitFor();
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
