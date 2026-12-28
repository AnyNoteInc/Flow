import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

// S8-02: an answer is Markdown with a table, coloured code and a diagram, and the page policy allows all of it.
test('an answer shows its table, code and diagram, and its links open in the built-in browser', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-answers-'));
  const shot = name => process.env.FLOW_E2E_SHOTS && page.screenshot({ path: join(process.env.FLOW_E2E_SHOTS, name + '.png') });
  const errors = [];
  let desktop, page;
  try {
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(() => {
      window.violations = [];
      // Zod probes for eval on its own and works without it.
      document.addEventListener('securitypolicyviolation', event => { if (event.blockedURI !== 'eval') window.violations.push(event.effectiveDirective + ' ' + event.blockedURI); });
      // The test does not touch the clipboard of this computer.
      document.execCommand = () => {
        const event = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
        document.dispatchEvent(event);
        window.copied = event.clipboardData.getData('text/plain');
        return true;
      };
    });
    await page.evaluate(() => { location.hash = '#/overview'; });
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Покажи схему процесса');
    await page.keyboard.press('Enter');
    const answer = page.getByRole('log', { name: 'Сообщения чата' }).locator('article[data-role=assistant]');
    await answer.getByRole('heading', { name: 'Как устроен процесс' }).waitFor();
    assert.equal(await answer.getByRole('columnheader').count(), 3);
    assert.equal(await answer.getByRole('listitem').count(), 3);
    const bold = answer.locator('strong', { hasText: '«Разбор ошибок»' });
    assert.equal(await bold.evaluate(el => getComputedStyle(el).fontSize === getComputedStyle(el.parentElement).fontSize), true);

    const drawing = answer.locator('figure.diagram');
    await drawing.locator('> img').waitFor();
    const [width, height] = await drawing.locator('> img').evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight]; });
    assert.ok(width > 200 && height > 40, 'The diagram is drawn: ' + width + ' × ' + height);
    await drawing.getByRole('button', { name: 'Код' }).click();
    await drawing.getByText('flowchart LR').waitFor();
    await drawing.getByRole('button', { name: 'Скрыть код' }).click();
    await drawing.getByRole('button', { name: 'Увеличить схему' }).click();
    await page.getByRole('dialog', { name: 'Блок-схема' }).waitFor();
    await shot('answer-diagram');
    await page.keyboard.press('Escape');

    const code = answer.locator('figure.markdown-code');
    await code.locator('.tok-keyword', { hasText: 'export' }).waitFor();
    await code.getByRole('button', { name: 'Скопировать код' }).click();
    assert.match(await page.evaluate(() => window.copied), /^export const total = .*0\)$/);
    await shot('answer');

    // The theme draws the diagram again in its own colours.
    const light = await drawing.locator('> img').getAttribute('src');
    await page.evaluate(() => window.flow.settings.set('general', { theme: 'dark' }));
    await page.waitForFunction(old => document.querySelector('figure.diagram > img')?.src !== old, light);
    await shot('answer-dark');

    await answer.getByRole('link', { name: 'панель на этом компьютере' }).click();
    await page.getByRole('status').filter({ hasText: 'Ссылка ведёт на этот компьютер' }).waitFor();
    assert.deepEqual((await page.evaluate(() => window.flow.browser.state())).tabs, []);
    await answer.getByRole('link', { name: 'описание процесса' }).click();
    const panel = page.getByRole('complementary', { name: 'Рабочая панель' });
    await panel.getByRole('list', { name: 'Вкладки браузера' }).getByRole('listitem').waitFor();
    assert.equal(await panel.getByRole('tab', { name: 'Браузер' }).getAttribute('aria-selected'), 'true');
    assert.equal((await page.evaluate(() => window.flow.browser.state())).tabs.length, 1);
    assert.deepEqual(await page.evaluate(() => window.violations), []);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
