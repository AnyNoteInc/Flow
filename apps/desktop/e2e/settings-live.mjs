import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { becomes } from './support/becomes.mjs';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';
import { approveNotes, publishNotes } from './support/publish-notes.mjs';
import { choose } from './support/select.mjs';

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
  { name: 'MCP-серверы', ready: page => page.getByText('Серверов пока нет.'), off: ['memory_propose'] },
  { name: 'Процессы и правила', ready: page => page.getByRole('link', { name: 'Маршрут чата' }) },
  { name: 'Наблюдения', ready: page => page.getByRole('combobox', { name: 'Куда уведомлять' }) },
  // A role cannot do more than its limit: such a row says «Ограничение роли».
  { name: 'Права и безопасность', ready: page => page.getByText('workflow_list', { exact: true }), off: ['memory_propose'] },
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

    // «Данные и журналы»: a copy of the settings is made. Only the training profile moves the folder of the runs.
    await groups.getByRole('button', { name: 'Данные и журналы', exact: true }).click();
    await form.getByRole('button', { name: 'Создать копию' }).click();
    const copy = await form.getByText(/^Копия проверена · /).textContent();
    await access(join(home, copy.split(' · ')[1]));
    await form.getByText(/Последняя копия · /).waitFor();
    assert.equal(await form.getByRole('combobox', { name: 'Рабочая папка прогонов' }).count(), 0);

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

// S8-13: the same settings, moved to a file and back, a term for the history, a copy restored and the state reset.
test('outside the training profile settings are exported and imported, copies are restored and the state is reset', { timeout: 360_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livedata-'));
  const file = join(home, 'flow.export.toml');
  let desktop, page, form;
  const asked = () => desktop.evaluate(() => globalThis.asked.splice(0));
  const open = async () => {
    desktop = await launchCompany(home, app);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    await desktop.evaluate(({ dialog }) => {
      globalThis.asked = []; globalThis.answer = 1;
      dialog.showMessageBox = async (_window, options) => { globalThis.asked.push(options.message); return { response: globalThis.answer }; };
    });
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('navigation', { name: 'Группы настроек' }).getByRole('button', { name: 'Данные и журналы', exact: true }).click();
    form = page.locator('.preferences-form');
    await form.getByRole('button', { name: 'Сравнить настройки' }).waitFor();
  };
  const press = name => form.getByRole('button', { name, exact: true }).click();
  const theme = () => page.evaluate(async () => (await window.flow.settings.get('general')).theme);
  const closed = () => new Promise(resolve => { desktop.process().once('exit', resolve); });
  const app = await companyPackage();
  try {
    await open();
    await press('Сравнить настройки');
    await form.getByText(/нет файла flow\.export\.toml/).waitFor();
    // Nothing of the history is removed until the person chooses a term.
    await form.getByRole('combobox', { name: 'Хранение истории прогонов' }).getByText('Без срока').waitFor();
    await choose(form.getByRole('combobox', { name: 'Хранение истории прогонов' }), '90');
    await becomes(page, async () => (await window.flow.settings.storage()).runRetentionDays === 90);
    await press('Экспорт всех настроек');
    await form.getByText(/Сохранено в папке «Потока»/).waitFor();
    const text = await readFile(file, 'utf8');
    assert.match(text, /runRetentionDays = 90/);
    assert.doesNotMatch(text, /billing-api|secret/);
    await writeFile(file, text.replace('theme = "light"', 'theme = "dark"'));
    await press('Сравнить настройки');
    await form.getByText('Тёмная').waitFor();
    await press('Подтвердить импорт');
    await form.getByText(/Настройки перенесены/).waitFor();
    assert.deepEqual(await asked(), ['Применить изменения из flow.export.toml?']);
    assert.equal(await theme(), 'dark');

    // The copy made before the import brings the light theme back, after the person agrees and the application closes.
    const selected = page.getByRole('combobox', { name: 'Копия настроек' });
    await selected.waitFor();
    let exit = closed();
    await press('Восстановить из копии');
    await exit;
    await open();
    assert.equal(await theme(), 'light');

    const ready = async () => {
      await page.getByRole('link', { name: 'Процессы', exact: true }).click();
      await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
    };
    await ready();
    const { target } = await publishNotes(page, 'plain-notes');
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('navigation', { name: 'Группы настроек' }).getByRole('button', { name: 'Данные и журналы', exact: true }).click();
    await desktop.evaluate(() => { globalThis.answer = 0; });
    await press('Сбросить состояние');
    await form.getByText('Сброс отменён').waitFor();
    assert.deepEqual(await asked(), ['Сбросить состояние «Потока»?']);
    await writeFile(join(home, 'state/runs/marker'), 'a run');
    await desktop.evaluate(() => { globalThis.answer = 1; });
    exit = closed();
    await press('Сбросить состояние');
    await exit;
    await assert.rejects(access(join(home, 'state/runs/marker')), { code: 'ENOENT' });
    await access(file);
    // The application starts again on a new state with the same settings. Its process waits for a new publication: an earlier approval never works again.
    await open();
    assert.equal(await page.evaluate(async () => (await window.flow.settings.storage()).runRetentionDays), 90);
    await ready();
    await becomes(page, async ({ id }) => (await window.flow.workflows.get(id)).deployment === 'blocked', target);
    await assert.rejects(page.evaluate(({ id, version }) => window.flow.runs.start({ workflowId: id, version }), target));
    await page.locator('a[href*="workflow=plain-notes"]').click();
    await page.getByText('Прежнее решение больше не действует. Опубликуйте процесс снова.').waitFor();
    await approveNotes(page, target);
    const { runId } = await page.evaluate(({ id, version }) => window.flow.runs.start({ workflowId: id, version }), target);
    await becomes(page, async id => (await window.flow.runs.get(id)).status === 'completed', runId, { timeout: 60_000 });
  } finally {
    await desktop?.close().catch(() => {});
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
