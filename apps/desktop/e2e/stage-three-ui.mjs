import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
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
      const config = '[mcp_servers.docs]\ncommand="flow-search"\nenabled_tools=["search","add_comment"]\n' +
        '[mcp_servers.docs.flow]\nagents=["chat","analyst"]\n';
      for (const [theme, width, height] of [['dark', 860, 600], ['light', 1440, 960]]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(theme => window.flow.settings.set('general', { theme }), theme);
        await page.locator('html[data-theme=' + theme + ']').waitFor();
        await go('settings');
        await group('Память');
        const budget = page.getByLabel('Объём контекста', { exact: true });
        await budget.fill('17000');
        await page.getByText(/Укажите целое число/).waitFor();
        await budget.fill('4000');
        await page.getByText(/Укажите целое число/).waitFor({ state: 'hidden' });
        const weekly = page.getByRole('switch', { name: 'Еженедельная уборка' });
        await activate(weekly, 'Space');
        assert.ok(await page.getByLabel('День уборки').isDisabled());
        await activate(weekly, 'Space');
        assert.ok(await page.getByLabel('День уборки').isEnabled());
        await fits('memory settings');
        await group('Агенты и скиллы');
        await choose(page.getByLabel('Профиль или скилл'), 'profile/reviewer');
        await activate(button('Создать свою копию'));
        await page.getByLabel('Текст Markdown').waitFor();
        await fits('profile editor');
        await activate(button('Отменить правку'));
        await group('Наборы команды');
        await page.getByText('Наборов пока нет.').waitFor();
        await fits('empty packages');
        await group('Репозитории');
        await activate(button('Добавить репозиторий'));
        await page.getByLabel('Учебный проект', { exact: true }).waitFor();
        assert.ok(await page.getByRole('switch', { name: 'Код не покидает периметр' }).isChecked());
        await fits('repository editor');
        await activate(button('Отмена', region('Учебные репозитории')));
        await group('MCP-серверы');
        const servers = region('Внешние MCP-серверы');
        if (theme === 'dark') {
          await servers.getByText(/Добавьте TOML-файл/).waitFor();
          await writeFile(path, '[invalid');
          await servers.getByRole('alert').first().waitFor();
          await writeFile(path, config);
          await activate(button('Подтвердить версию', servers));
        }
        await button('Отозвать доступ', servers).waitFor();
        assert.equal(await servers.getByRole('alert').count(), 0);
        await fits('MCP sources');
        await group('Права и безопасность');
        await region('Права внешних серверов').getByLabel('Узел stdio/flow-search').waitFor();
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

        await go('memory?tab=processes');
        await page.getByText('Здесь появятся заметки').waitFor();
        await activate(button('Добавить заметку'));
        const note = page.getByLabel('Новая заметка');
        await note.fill('password=unsafe');
        await activate(button('Предложить во «Входящие»'));
        await page.getByText(/Проверьте область/).waitFor();
        await note.fill('Сверить срок встречи · ' + width);
        await fits('manual proposal', '.note-content');
        await activate(button('Предложить во «Входящие»'));
        await page.getByText(/Проверьте предложение во/).waitFor();
        await go('inbox');
        const proposal = page.getByRole('article', { name: 'Предложение памяти' });
        await activate(button('Исправить', proposal));
        await fits('note editor', '.decision-card');
        await activate(button('Отмена', proposal));
        await activate(button('Отклонить', proposal));
        await proposal.waitFor({ state: 'detached' });

        await go('processes?workflow=mail-digest&template=1');
        await until(page, async session => (await window.flow.mail.status(session)).ready, owner, 75_000);
        const inspector = page.locator('.workflow-inspector');
        await activate(button('Собрать сводку', inspector));
        await inspector.getByText('Шаг 2 из 6').waitFor();
        await fits('mail workflow', '.workflow-page');
        await activate(button('Запустить разбор'));
        await until(page, async session => (await window.flow.inbox.mail(session)).length, owner);
        await activate(page.getByRole('link', { name: 'Перейти во «Входящие»' }));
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
