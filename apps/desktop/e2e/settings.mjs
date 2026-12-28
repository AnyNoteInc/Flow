import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch as launchDesktop } from './support/launch.mjs';
import Database from 'better-sqlite3';
import { choose, chosen } from './support/select.mjs';

test('settings survive restart, appear immediately and are audited in a separate database', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-settings-'));
  let desktop;
  async function launch() {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(6000);
    await page.getByRole('link', { name: 'Настройки' }).click();
    await page.getByRole('button', { name: 'Тёмная' }).waitFor();
    return page;
  }
  try {
    let page = await launch();
    await assert.rejects(page.evaluate(() => window.flow.settings.set('general', { slots: 1 })), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('general', { token: 'test' })), /INVALID_REQUEST/);
    await page.getByRole('button', { name: 'Тёмная' }).click();
    await page.locator('html[data-theme=dark]').waitFor();
    await page.getByRole('searchbox').fill('срок');
    await choose(page.getByLabel('Срок до архивации'), '14');
    await choose(page.getByLabel('Подробность журнала'), 'debug');
    await page.getByText('Сохранено на этом устройстве').waitFor();
    assert.deepEqual(await page.evaluate(() => window.flow.settings.get('data')), { logRetentionDays: 14, logLevel: 'debug', runRetentionDays: 30, workspace: 'workspace' });
    await page.getByRole('searchbox').clear();
    await page.getByRole('button', { name: 'Обновления', exact: true }).click();
    await page.getByText('Проверка работает в установленном приложении.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Проверить обновления' }).isDisabled(), true);
    // A build without a number of its own looks for releases until the person asks for more.
    assert.equal((await page.evaluate(() => window.flow.updates.status())).channel, 'stable');
    const early = page.getByRole('switch', { name: 'Предлагать пробные сборки' });
    assert.equal(await early.isChecked(), false);
    // The switch follows the saved value, so it turns once the core has answered.
    await early.click();
    await page.getByText('Сохранено на этом устройстве').waitFor();
    await page.getByRole('switch', { name: 'Предлагать пробные сборки', checked: true }).waitFor();
    await desktop.close();
    desktop = undefined;

    page = await launch();
    await page.locator('html[data-theme=dark]').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Тёмная' }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    assert.equal(await chosen(page.getByLabel('Срок до архивации')), '14');
    assert.equal(await chosen(page.getByLabel('Подробность журнала')), 'debug');
    const update = await page.evaluate(() => window.flow.updates.status());
    assert.equal(update.channel, 'pilot');
    assert.equal(update.configured, false);
    await assert.rejects(page.evaluate(() => window.flow.updates.check('https://example.org')), /INVALID_REQUEST/);
    const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      const rows = runtime.prepare("SELECT fields FROM audit_log WHERE action = 'settings.changed' ORDER BY id").pluck().all();
      assert.deepEqual(rows, ['["theme"]', '["logRetentionDays"]', '["logLevel"]', '["updateChannel"]']);
    } finally {
      runtime.close();
    }
    const backups = await readdir(join(home, 'backups'));
    assert.ok(backups.some(file => /^flow-.*\.db$/.test(file)));
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
