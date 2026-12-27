import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

test('Material surfaces use local assets, keep keyboard access and fit desktop breakpoints', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-material-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.getByRole('heading', { name: 'Входящие', level: 1 }).waitFor();
    const nav = page.getByRole('navigation', { name: 'Основная навигация' });
    const menu = nav.getByRole('button', { name: /меню/ });
    assert.equal(await menu.getAttribute('aria-expanded'), 'true');
    await menu.focus();
    await page.keyboard.press('Space');
    await nav.locator('[aria-expanded="false"]').waitFor();
    assert.equal(await nav.getByRole('link', { name: 'Входящие' }).getAttribute('aria-current'), 'page');
    await page.keyboard.press('ControlOrMeta+k');
    const search = page.getByRole('textbox', { name: 'Поиск по разделам' });
    await search.fill('вход');
    await page.keyboard.press('ControlOrMeta+k');
    await search.waitFor({ state: 'hidden' });
    await page.keyboard.press('ControlOrMeta+k');
    await search.waitFor();
    assert.equal(await search.inputValue(), '');
    // A native dialog queues its close event. Reopening in the same task
    // must clear the old filter before focus and ignore the delayed close.
    await search.fill('жур');
    const reopened = await search.evaluate(field => {
      const toggle = () => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyK', ctrlKey: true, cancelable: true }));
      toggle();
      toggle();
      return { value: field.value, focused: field === document.activeElement };
    });
    assert.deepEqual(reopened, { value: '', focused: true });
    await search.fill('настро');
    await search.evaluate(field => field.closest('dialog').dispatchEvent(new Event('close')));
    assert.equal(await search.inputValue(), 'настро');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Тёмная' }).waitFor();
    assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'Enter must not activate the previous focus target');
    const schemes = [];
    for (const name of ['Светлая', 'Тёмная']) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.locator('html[data-theme=' + (name === 'Светлая' ? 'light' : 'dark') + ']').waitFor();
      const theme = await page.evaluate(async () => {
        await document.fonts.ready;
        const active = document.querySelector('nav [aria-current="page"]');
        const sheet = getComputedStyle(active);
        return {
          font: document.fonts.check('16px "Roboto Variable"', 'Поток') && sheet.fontFamily.includes('Roboto Variable'),
          local: performance.getEntriesByType('resource').every(asset => !/^https?:/.test(asset.name)),
          path: !!active.querySelector('svg path[d]'),
          primary: sheet.getPropertyValue('--md-sys-color-primary').trim(),
          motion: sheet.transitionDuration,
        };
      });
      assert.equal(theme.font && theme.local && theme.path, true);
      assert.equal(theme.motion, '0s');
      assert.match(theme.primary, /^#[a-f0-9]{6}$/);
      schemes.push(theme.primary);
    }
    assert.notEqual(schemes[0], schemes[1]);
    await openTab(page, 'Расширения', 'Codex');
    const notice = page.locator('.computer-card');
    await notice.waitFor();
    assert.ok((await notice.boundingBox()).y > (await page.getByRole('heading', { name: 'Расширения', level: 1 }).boundingBox()).y);
    await nav.getByRole('link', { name: 'Память', exact: true }).click();
    await page.getByText(/Память пока пуста/).waitFor();
    await nav.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    const memory = page.getByRole('button', { name: 'Открыть папку' });
    await memory.waitFor();
    assert.deepEqual(await memory.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.gap, style.paddingRight];
    }), ['8px', '20px']);
    await page.getByRole('button', { name: 'Общие', exact: true }).click();
    const destinations = {
      'Настройки': '.preferences-groups', 'Чат': '.chat-shell', 'Входящие': '.inbox',
      'Процессы': '.engine-panel', 'Процессы/Прогоны': '.queue-stats', 'Процессы/Расписание': '.schedule-page',
      'Расширения/Codex': '.connection-grid', 'Расширения/MCP-серверы': '.settings-policies', 'Расширения/Скиллы': '.extension-layout',
      'Наблюдения': '.watch-toolbar', 'Активность': '.activity-days', 'Репозитории': '.repos-empty',
      'Расширения': '[role=tablist]', 'Память': '.memory-bar', 'Журналы': '.log-book',
    };
    for (const [width, height, theme] of [[1440, 960, 'Светлая'], [860, 600, 'Тёмная']]) {
      await page.setViewportSize({ width, height });
      for (const [place, selector] of Object.entries(destinations)) {
        const [label, tab] = place.split('/');
        const link = nav.getByRole('link', { name: label, exact: true });
        await link.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('heading', { name: label, level: 1, exact: true }).waitFor();
        if (tab) {
          const inner = page.getByRole('navigation', { name: 'Раздел «' + label + '»' }).getByRole('link', { name: tab, exact: true });
          // The section opens on its first tab; until then the tabs of the previous page may still be there.
          await page.getByRole('navigation', { name: 'Раздел «' + label + '»' }).getByRole('link').first().and(page.locator('[aria-current=page]')).waitFor();
          await inner.focus();
          await page.keyboard.press('Enter');
          await inner.and(page.locator('[aria-current=page]')).waitFor();
          assert.equal(await inner.evaluate(link => link === document.activeElement), true);
        }
        await page.locator(selector).first().waitFor();
        if (label === 'Настройки') {
          await page.getByRole('button', { name: theme, exact: true }).click();
          await page.locator('html[data-theme=' + (theme === 'Светлая' ? 'light' : 'dark') + ']').waitFor();
        }
        if (place === 'Расширения') await page.getByRole('link', { name: 'Выбрать роль в схеме процесса' }).waitFor();
        assert.equal(await link.getAttribute('aria-current'), 'page');
        assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), place + ' at ' + width);
      }
    }
    await menu.click();
    await nav.locator('[aria-expanded="true"]').waitFor();
    assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
