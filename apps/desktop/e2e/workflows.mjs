import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { createSummary, saved, tile, until } from './support/workflow.mjs';

test('the process page shows the built-in topology, saves edits by itself and keeps durable versions', { timeout: 120_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-workflow-'));
  const errors = [];
  let desktop, page;
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByRole('textbox', { name, exact: true });
  const read = () => page.evaluate(() => window.flow.workflows.get('morning-digest'));
  const order = () => page.locator('.workflow-tile strong').allTextContents();
  /** Another window, the chat or the disk changes the draft. */
  const elsewhere = project => page.evaluate(async project => {
    const { revision, digest, graph } = (await window.flow.workflows.get('morning-digest')).draft;
    await window.flow.workflows.saveDraft({ graph: { ...graph, project }, expected: { revision, digest } });
  }, project);
  const open = async () => {
    desktop = await launch(home, { sentry: true });
    page = await desktop.firstWindow();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.name));
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
  };
  try {
    await open();
    await page.getByRole('link', { name: 'Открыть схему «Разбор ошибок»' }).click();
    await tile(page, 'Ошибка Sentry').click();
    assert.equal(await tile(page, 'Одобрение').count(), 1);
    assert.equal(await button('Добавить блок').count(), 0);
    await page.getByRole('link', { name: 'Все процессы' }).click();
    await createSummary(page);
    await tile(page, 'Сводка Codex').click();
    await field('Инструкция').fill('Составь список проблем.');
    await field('Название').fill('Список проблем');
    await saved(page);
    // Version 1 is the template; saves of one sitting are one version after it.
    assert.equal((await read()).draft.revision, 2);
    // From the keyboard: a copy of the block, then one place earlier.
    await tile(page, 'Список проблем').focus();
    await page.keyboard.press('Meta+d');
    await until(page, () => document.activeElement?.dataset.tile?.startsWith('agent-') || document.querySelectorAll('.workflow-tile').length === 5);
    assert.deepEqual(await order(), ['Запуск', 'Ошибки Sentry', 'Список проблем', 'Список проблем 2', 'Черновик сообщения']);
    await tile(page, 'Список проблем 2').focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await until(page, () => document.querySelectorAll('.workflow-tile strong')[2].textContent === 'Список проблем 2');
    await page.keyboard.press('Backspace');
    await until(page, () => document.querySelectorAll('.workflow-tile').length === 4);
    await page.keyboard.press('Meta+z');
    assert.deepEqual(await order(), ['Запуск', 'Ошибки Sentry', 'Список проблем 2', 'Список проблем', 'Черновик сообщения']);
    await saved(page);
    await page.getByRole('tab', { name: 'Прогоны' }).click();
    await page.getByText(/Прогонов ещё не было/).waitFor();
    await desktop.close();
    desktop = undefined;

    await open();
    await page.getByRole('link', { name: 'Открыть схему «Утренняя сводка»' }).click();
    await tile(page, 'Список проблем').click();
    assert.equal(await field('Инструкция').inputValue(), 'Составь список проблем.');
    // The page fits the smallest window, with a panel over the canvas and without it.
    for (const close of [false, true]) {
      await page.setViewportSize({ width: 860, height: 630 });
      if (close) await page.keyboard.press('Escape');
      assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), true);
    }
    await page.setViewportSize({ width: 1360, height: 900 });

    // A version from elsewhere is taken at once while nothing here is unsaved.
    await elsewhere('second');
    await until(page, async () => (await window.flow.workflows.get('morning-digest')).draft.graph.project === 'second');
    await tile(page, 'Список проблем').click();
    const both = async () => {
      const { graph } = (await read()).draft;
      return [graph.project, graph.nodes.find(node => node.name === 'Список проблем').parameters.prompt];
    };
    // With an unsaved edit the person decides whose version stays.
    await field('Инструкция').fill('');
    await elsewhere('third');
    await page.getByText(/Черновик изменили в другом месте/).waitFor();
    await field('Инструкция').fill('Моя правка');
    await button('Взять новую версию').click();
    await saved(page);
    assert.deepEqual(await both(), ['third', 'Составь список проблем.']);
    assert.equal(await field('Инструкция').inputValue(), 'Составь список проблем.');
    await field('Инструкция').fill('');
    await elsewhere('fourth');
    await page.getByText(/Черновик изменили в другом месте/).waitFor();
    await field('Инструкция').fill('Моя правка');
    await button('Оставить мои правки').click();
    await saved(page);
    assert.deepEqual(await both(), ['third', 'Моя правка']);

    await page.getByRole('tab', { name: 'Версии' }).click();
    const versions = page.getByRole('listbox', { name: 'Версии' }).getByRole('option');
    const count = await versions.count();
    assert.ok(count > 1);
    await versions.last().click();
    await page.getByText('Что с тех пор изменилось').waitFor();
    await button('Вернуть эту версию').click();
    await until(page, async count => (await window.flow.workflows.get('morning-digest')).changes.length > count, count);
    await tile(page, 'Сводка Codex').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
