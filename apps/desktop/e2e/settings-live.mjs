import assert from 'node:assert/strict';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

// S8-05: the settings as the released application shows them. Its core has fewer services than the training profile of
// the other tests, so every section is opened here: nothing fails, nothing speaks of training data, and a control that
// is off is off for a reason a person can see. «ready» is what the section shows last.
const sections = [
  { name: 'Общие', ready: page => page.getByRole('switch', { name: 'Работать из трея' }) },
  { name: 'Codex и модели', ready: page => page.getByRole('combobox', { name: 'Число слотов' }) },
  // Both buttons wait for an address.
  { name: 'Computer use', ready: page => page.getByText('Сохранённых входов нет.'), off: ['Разрешить сайт', 'Сохранить'] },
  { name: 'Агенты и скиллы', ready: page => page.getByText('AGENTS.md', { exact: true }) },
  // Nothing is changed yet. The memory of the processes can be reset once its account is known.
  { name: 'Память', title: 'Память Codex', ready: page => page.locator('button:enabled', { hasText: 'Сбросить память процессов' }), off: ['Сохранить правила'] },
  // The rehearsal build has no registry of MCP servers: S8-06 opens this section there.
  { name: 'MCP-серверы' },
  { name: 'Процессы и правила', ready: page => page.getByRole('link', { name: 'Маршрут чата' }) },
  { name: 'Наблюдения', ready: page => page.getByRole('combobox', { name: 'Проверок через Codex в день' }) },
  // A role cannot do more than its limit: such a row says «Ограничение роли».
  { name: 'Права и безопасность', ready: page => page.getByText('workflow_list', { exact: true }), off: ['memory_search', 'memory_propose', 'confirm_action'] },
  { name: 'Данные и журналы', ready: page => page.getByRole('button', { name: 'Создать копию' }) },
  // «Проверка работает в установленном приложении.» stands above the button.
  { name: 'Обновления', ready: page => page.getByText('Проверка работает в установленном приложении.'), off: ['Проверить обновления'] },
];

test('outside the training profile the settings show only what works, and old links find the new places', { timeout: 120_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livesettings-'));
  let desktop;
  try {
    desktop = await launchCompany(home, await companyPackage());
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const main = page.getByRole('main');

    // The tab «Codex» holds the sign-in and Computer Use, and nothing else. The menu names Codex only when it needs the person.
    assert.equal(await page.locator('.rail-note').count(), 0);
    await openTab(page, 'Расширения', 'Codex');
    const tabs = page.getByRole('navigation', { name: 'Раздел «Расширения»' });
    const current = tabs.locator('[aria-current=page]');
    await current.getByText('Codex', { exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Computer Use', level: 2 }).waitFor();
    assert.deepEqual(await main.getByRole('heading', { level: 2 }).allTextContents(), ['Codex', 'Computer Use']);

    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    const groups = page.getByRole('navigation', { name: 'Группы настроек' });
    const form = page.locator('.preferences-form');
    await groups.waitFor();
    assert.deepEqual(await groups.getByRole('button').allTextContents(), sections.map(item => item.name));
    for (const { name, title = name, ready, off = [] } of sections) {
      if (!ready) continue;
      await groups.getByRole('button', { name, exact: true }).click();
      await form.getByRole('heading', { name: title, level: 2, exact: true }).waitFor();
      await ready(form).first().waitFor();
      await form.getByRole('button', { name: 'Экспорт группы' }).click();
      await form.getByText('Экспорт сохранён').waitFor();
      assert.deepEqual(await main.getByRole('alert').allTextContents(), [], name);
      assert.doesNotMatch(await form.innerText(), /учебн|тестовый профиль/i, name);
      const disabled = form.locator(':is(button, input:not([aria-hidden=true])):disabled, [role=combobox][aria-disabled=true]');
      assert.deepEqual(await disabled.evaluateAll(items => items.map(item => item.getAttribute('aria-label') ?? item.textContent.trim())), off, name);
      assert.ok(await main.evaluate(el => el.scrollWidth <= el.clientWidth), name);
    }

    // «Данные и журналы»: a copy of the settings is made; what this core refuses is not offered.
    await groups.getByRole('button', { name: 'Данные и журналы', exact: true }).click();
    await form.getByRole('button', { name: 'Создать копию' }).click();
    const copy = await form.getByText(/^Копия проверена · /).textContent();
    await access(join(home, copy.split(' · ')[1]));
    await form.getByText(/Последняя копия · /).waitFor();
    for (const name of ['Рабочая папка прогонов', 'Хранение истории прогонов']) assert.equal(await form.getByRole('combobox', { name }).count(), 0, name);
    for (const name of ['Экспорт всех настроек', 'Сбросить состояние']) assert.equal(await form.getByRole('button', { name }).count(), 0, name);

    // Links of the earlier settings: two sections moved, the other two have no place and open the first section.
    const follow = group => page.evaluate(id => { location.hash = '#/settings?group=' + id; }, group);
    for (const group of ['connectors', 'connections']) {
      await follow('general');
      await groups.waitFor();
      await follow(group);
      await current.getByText('Codex', { exact: true }).waitFor();
    }
    await follow('repos');
    await page.getByRole('heading', { name: 'Репозитории', level: 1 }).waitFor();
    await main.getByRole('button', { name: 'Добавить папку' }).waitFor();
    assert.equal(await main.getByRole('button').count(), 1);
    for (const group of ['packages', 'deployment']) {
      await follow(group);
      await form.getByRole('heading', { name: 'Общие', level: 2, exact: true }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
