import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('the workflow canvas separates the built-in topology, unsaved edits and durable revisions', { timeout: 90_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-workflow-'));
  const errors = [];
  let desktop, page;
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByRole('textbox', { name });
  const inspect = name => page.locator('.workflow-tile button').filter({ hasText: name });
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
    await page.locator('.workflow-cards a[href*="sentry-fix"]').click();
    await inspect('Ошибка Sentry').waitFor();
    assert.equal(await inspect('Одобрение').count(), 1);
    assert.equal(await button('Сохранить').count(), 0);
    await page.getByRole('link', { name: 'Все процессы' }).click();
    await button('Создать сводку').click();
    await field('Модель Codex').fill('test-local');
    await field('Инструкция').fill('Составь список проблем.');
    await page.getByText('Есть несохранённые изменения').waitFor();
    await button('Добавить проверку').click();
    await button('На шаг раньше').focus();
    await page.keyboard.press('Space');
    await page.getByText('Шаг 2 из 4').waitFor();
    await button('Сохранить').click();
    await page.getByText(/billing-api · Версия 2/).waitFor();
    await button('Прогоны').click();
    await page.getByText('У процесса ещё нет прогонов.').waitFor();
    await desktop.close();
    desktop = undefined;
    await open();
    await page.getByRole('link', { name: 'Открыть схему «Утренняя сводка»' }).click();
    await inspect('Сводка Codex').click();
    assert.equal(await field('Модель Codex').inputValue(), 'test-local');
    assert.equal(await field('Инструкция').inputValue(), 'Составь список проблем.');
    await page.getByText('Шаг 3 из 4').waitFor();
    await page.setViewportSize({ width: 860, height: 630 });
    assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await button('Версии').click();
    await page.getByText('Версия 1 → 2').waitFor();
    await page.getByText('Порядок «Сводка Codex» → 3', { exact: true }).waitFor();
    await button('Восстановить в черновик').click();
    await page.getByText(/billing-api · Версия 3/).waitFor();
    assert.equal(await field('Модель Codex').inputValue(), 'default');
    await field('Инструкция').fill('Моя правка');
    await page.evaluate(async () => {
      const { draft } = await window.flow.workflows.get('morning-digest');
      const { revision, digest, graph } = draft;
      await window.flow.workflows.saveDraft({ graph: { ...graph, project: 'second' }, expected: { revision, digest } });
    });
    await page.getByText(/Черновик изменён в другом окне/).waitFor();
    assert.equal(await field('Инструкция').inputValue(), 'Моя правка');
    await button('Сохранить').click();
    await page.getByText(/Черновик изменён в другом месте/).waitFor();
    await button('Загрузить с диска').click();
    await page.getByText(/second · Версия 4/).waitFor();
    await page.evaluate(async () => {
      const { draft: { graph } } = await window.flow.workflows.get('morning-digest');
      const agent = graph.nodes[1];
      const next = { ...agent, id: 'two', name: 'Второй агент', position: [500, 0] };
      await window.flow.workflows.saveDraft({ graph: { ...graph, id: 'pair', nodes: [agent, next],
        connections: { [agent.name]: { main: [[{ node: next.name, type: 'main', index: 0 }]] } } }, expected: null });
      location.hash = '#/processes?workflow=pair';
    });
    await button('Удалить шаг').click();
    await page.getByText('Шаг 1 из 1').waitFor();
    assert.equal(await field('Модель Codex').inputValue(), 'default');
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
