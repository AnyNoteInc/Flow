import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerDialogs, programFile } from './support/mcp-server.mjs';
import { testProfiles } from './support/stage-three.mjs';
import { proposeNote } from './support/memory.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

testProfiles('stage three forms work with the keyboard, recover from bad input and fit both themes and window sizes',
  { timeout: 125_000 }, async launch => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-surfaces-'));
    let app;
    try {
      app = await launch(home, { engine: true });
      const page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      const exceptions = [];
      page.on('pageerror', error => exceptions.push(error.name));
      const owner = await until(page, async () => {
        const { generation, route } = await window.flow.chat.state('main');
        return route && { generation };
      });
      const go = hash => page.evaluate(hash => { location.hash = '#/' + hash; }, hash);
      const button = (name, root = page) => root.getByRole('button', { name, exact: true });
      const region = name => page.getByRole('region', { name, exact: true });
      async function activate(item, key = 'Enter') {
        await item.scrollIntoViewIfNeeded();
        await item.focus();
        assert.ok(await item.evaluate(el => document.activeElement === el));
        await page.keyboard.press(key);
      }
      const group = name => activate(button(name, page.getByRole('navigation', { name: 'Группы настроек' })));
      async function fits(name, selector = '.preferences-form') {
        const panel = page.locator(selector).first();
        await panel.waitFor();
        const problems = await panel.evaluate(async panel => {
          await document.fonts.ready;
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
          const main = document.querySelector('main');
          const edge = main.getBoundingClientRect();
          const errors = [main, panel].filter(el => el.scrollWidth > el.clientWidth + 1)
            .map(el => [el.tagName, el.clientWidth, el.scrollWidth]);
          for (const el of panel.querySelectorAll('button, input:not([aria-hidden=true]), textarea')) {
            const { width, left, right } = el.getBoundingClientRect();
            if (!width || el.closest('.workflow-canvas')) continue;
            if (left < edge.left - 1 || right > edge.right + 1) errors.push([el.tagName, Math.round(left), Math.round(right)]);
          }
          return errors;
        });
        assert.deepEqual(problems, [], name + ' at ' + page.viewportSize().width + 'px');
      }
      const path = join(home, 'mcp/docs.toml');
      const config = programFile('docs') + 'enabled_tools=["search","add_comment"]\n' +
        '[mcp_servers.docs.flow]\nagents=["chat","analyst"]\n';
      for (const [theme, width, height] of [['dark', 860, 600], ['light', 1440, 960]]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(theme => window.flow.settings.set('general', { theme }), theme);
        await page.locator('html[data-theme=' + theme + ']').waitFor();
        await go('settings');
        await group('Память');
        const weekly = page.getByRole('switch', { name: 'Уборка раз в неделю' });
        await activate(weekly, 'Space');
        await page.getByLabel('День уборки').waitFor({ state: 'detached' });
        await weekly.and(page.locator(':enabled')).waitFor();
        await activate(weekly, 'Space');
        await page.getByLabel('День уборки').waitFor();
        await fits('memory settings');
        await go('extensions');
        await activate(page.getByRole('listbox', { name: 'Роли и профили' }).locator('[data-item="profile/reviewer"]'));
        await activate(button('Создать свою копию'));
        await page.getByLabel('Текст Markdown').waitFor();
        await fits('profile editor');
        await activate(button('Отменить правку'));
        await go('extensions/mcp');
        const servers = region('Внешние MCP-серверы');
        if (theme === 'dark') {
          await servers.getByText('Серверов пока нет.').waitFor();
          await answerDialogs(app, 1);
          await writeFile(path, '[invalid');
          await servers.getByRole('alert').first().waitFor();
          await writeFile(path, config);
          await activate(button('Включить', servers));
        }
        await button('Выключить', servers).waitFor();
        assert.equal(await servers.getByRole('alert').count(), 0);
        await fits('MCP sources');
        await go('settings');
        await group('Права и безопасность');
        await page.getByRole('combobox', { name: 'Чьи права' }).waitFor();
        await fits('MCP policies');
        await group('Данные и журналы');
        await activate(button('Создать копию'));
        await page.getByText(/Копия проверена/).waitFor();
        await page.getByLabel('Копия настроек', { exact: true }).waitFor();
        const transfer = region('Импорт настроек');
        if (theme === 'dark') {
          await activate(button('Сравнить настройки', transfer));
          await transfer.getByRole('alert').waitFor();
          await page.evaluate(() => window.flow.settings.export());
        }
        await activate(button('Сравнить настройки', transfer));
        await transfer.getByText('Сравнение настроек').waitFor();
        assert.equal(await transfer.getByRole('alert').count(), 0);
        await fits('import and backups');
        await activate(button('Отмена', transfer));
        await transfer.getByText('Импорт отменён').waitFor();

        await go('memory');
        if (theme === 'dark') await page.getByText(/Память пока пуста/).waitFor();
        await activate(button('Добавить заметку'));
        const form = page.getByRole('dialog', { name: 'Новая заметка' });
        // The form opens on the first thing to write, not on the list above it.
        assert.ok(await form.getByLabel('Название дела').evaluate(el => document.activeElement === el));
        await page.keyboard.type('Встреча');
        await form.getByRole('textbox', { name: 'Заметка', exact: true }).fill('password=unsafe');
        await activate(button('Сохранить', form));
        await form.getByText(/пароль или ключ/).waitFor();
        await form.getByRole('textbox', { name: 'Заметка', exact: true }).fill('Сверить срок встречи · ' + width);
        await fits('new note', '.note-form');
        await activate(button('Сохранить', form));
        await page.getByText('Сохранено: Дело «Встреча»').waitFor();
        await fits('notes', '.memory');
        const tabs = page.getByRole('tablist', { name: 'Что показать' });
        await activate(tabs.getByRole('tab', { name: 'Все', exact: true }), 'ArrowRight');
        await page.getByRole('option', { name: /Встреча/, selected: true }).waitFor();
        await fits('matters', '.memory');
        await proposeNote(page, home, 'Сверить счёт · ' + width);
        await page.reload();
        await go('inbox');
        const proposal = page.getByRole('article', { name: 'Предложение памяти' });
        await activate(button('Исправить', proposal));
        await fits('note editor', '.decision-card');
        await activate(button('Вернуть как было', proposal));
        await activate(button('Не сохранять', proposal));
        await proposal.waitFor({ state: 'detached' });

        await go('processes?workflow=mail-digest&template=1');
        await until(page, async session => (await window.flow.mail.status(session)).ready, owner, 75_000);
        const panel = page.locator('.side-panel');
        await activate(button('Собрать сводку', panel));
        await panel.getByRole('heading', { name: 'Собрать сводку' }).waitFor();
        await fits('mail workflow', '.workflow-page');
        await activate(button('Запустить разбор'));
        await until(page, async session => (await window.flow.inbox.mail(session)).length, owner);
        await activate(page.locator('.workflow-page').getByRole('link', { name: 'Входящие', exact: true }));
        const summary = page.getByRole('article', { name: 'Сводка по письмам' });
        await activate(button('Исправить', summary));
        await fits('mail editor', '.decision-card');
        await activate(button('Отмена', summary));
        await activate(button('Отклонить', summary));
        await until(page, async session => !(await window.flow.mail.status(session)).busy, owner);
      }
      assert.deepEqual(exceptions, []);
    } finally {
      try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
    }
  });
