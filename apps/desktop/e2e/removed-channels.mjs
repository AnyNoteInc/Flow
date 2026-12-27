import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { leaveChannels, meetOldProcess, writeOnce } from './support/old-profile.mjs';
import { prepareSummary } from './support/workflow.mjs';

test('a training profile with the removed channels opens, repairs its old process and goes on with the others', { timeout: 300_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-channels-'));
  let desktop, page;
  const errors = [];
  const open = async () => {
    desktop = await launch(home, { engine: true });
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(error.message));
  };
  try {
    await open();
    await prepareSummary(page);
    await writeOnce(page);
    await desktop.close();
    desktop = undefined;
    const run = await leaveChannels(home, 'replay');

    await open();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
    await page.getByRole('link', { name: /^Открыть схему «Утренняя сводка»/ }).click();
    await page.getByRole('status').filter({ hasText: /^Опубликован/ }).waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    await page.getByRole('status').filter({ hasText: /Прогон .* Завершён/ }).waitFor({ timeout: 40_000 });
    await meetOldProcess(home, page, run);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
