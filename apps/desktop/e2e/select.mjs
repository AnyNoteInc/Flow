import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { chosen, open } from './support/select.mjs';

test('lists open under the page policy, and follow the keyboard', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-select-'));
  const shot = name => process.env.FLOW_E2E_SHOTS && page.screenshot({ path: join(process.env.FLOW_E2E_SHOTS, name + '.png') });
  const errors = [];
  let desktop, page;
  try {
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(6500);
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(() => {
      window.violations = [];
      // Zod probes for eval on its own and works without it, so only styles are checked.
      document.addEventListener('securitypolicyviolation', event => {
        if (event.effectiveDirective.startsWith('style-src')) window.violations.push(event.effectiveDirective);
      });
    });
    const lists = page.locator('.flow-select-popup:visible');
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    const language = page.getByRole('combobox', { name: 'Язык', exact: true });
    assert.equal(await chosen(language), 'ru');
    await open(language);
    await shot('select-settings');
    assert.equal(await lists.getByRole('option', { selected: true }).textContent(), 'Русский');
    const [field, list] = [await language.boundingBox(), await lists.boundingBox()];
    assert.ok(list.y >= field.y + field.height && Math.abs(list.x - field.x) < 1 && list.width >= field.width - 1);
    await page.keyboard.press('Escape');
    await lists.waitFor({ state: 'hidden' });
    assert.equal(await language.evaluate(el => el === document.activeElement), true);

    const highlighted = name => lists.locator('[data-highlighted]:focus').filter({ hasText: name }).waitFor();
    await page.keyboard.press('ArrowDown');
    await highlighted('Русский');
    await page.keyboard.press('ArrowDown');
    await highlighted('Как в системе');
    await page.keyboard.press('Enter');
    await page.locator('html[data-language=system]').waitFor();
    assert.equal(await chosen(language), 'system');

    assert.deepEqual(await page.evaluate(() => window.violations), []);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
