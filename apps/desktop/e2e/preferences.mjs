import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { choose, open as openList } from './support/select.mjs';

test('11 settings groups expose scoped sources, conflicts and applied preferences across restarts', { timeout: 100_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-prefs-'));
  let desktop, page;
  const button = name => page.getByRole('button', { name, exact: true });
  const setting = name => page.getByRole('combobox', { name, exact: true });
  const toggle = name => page.getByRole('switch', { name, exact: true });
  const saved = () => page.locator('footer[data-state=saved]').waitFor();
  async function open() {
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(6500);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await button('Тёмная').waitFor();
  }
  try {
    await open();
    const groups = page.getByRole('navigation', { name: 'Группы настроек' });
    assert.equal(await groups.getByRole('button').count(), 8);
    for (const label of await groups.getByRole('button').allTextContents()) {
      await groups.getByRole('button', { name: label.trim(), exact: true }).click();
      const header = page.locator('.preferences-form header');
      assert.equal(await header.getByRole('heading').textContent(), label.trim());
      // The screens speak to the person only, without the names of files and tables (S8-14).
      assert.doesNotMatch(await page.locator('.preferences-form').innerText(), /flow\.db|runtime\.db|versions\.json/, label);
      assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), label);
    }
    await button('Общие').click();
    await choose(setting('Язык'), 'system');
    await page.locator('html[data-language=system]').waitFor();
    await choose(setting('Боковое меню'), 'compact');
    await page.locator('.rail[data-compact=true]').waitFor();
    const taken = (await openList(setting('Быстрый переход'))).and(page.locator('[data-value=I]'));
    assert.equal(await taken.getAttribute('aria-disabled'), 'true');
    await page.keyboard.press('Escape');
    await assert.rejects(page.evaluate(() => window.flow.settings.set('general', { shortcuts: { jump: 'I', inbox: 'I' } })), /INVALID_REQUEST/);
    await choose(setting('Быстрый переход'), 'J');
    await saved();
    await page.keyboard.press('Control+j');
    await page.getByRole('dialog', { name: 'Быстрый переход' }).waitFor();
    await page.keyboard.press('Control+j');
    await page.getByRole('dialog', { name: 'Быстрый переход' }).waitFor({ state: 'hidden' });
    await button('Уведомление').click();
    await page.getByText('Поток · Проверка уведомлений').waitFor();
    for (const name of ['Уведомления', 'Автозапуск', 'Работать из трея']) {
      await toggle(name).click();
      await saved();
    }
    assert.deepEqual(await page.evaluate(async () => {
      const { settings } = window.flow;
      return Promise.all(['startup', 'close', 'notification'].map(action => settings.preview(action)));
    }), ['start', 'tray', 'none']);
    await button('Данные и журналы').click();
    await choose(setting('Что экспортировать'), 'general');
    await button('Экспортировать').click();
    const path = (await page.getByText(/^Сохранено в папке «Потока» · /).innerText()).split(' · ')[1];
    assert.match(path, /^exports\/general-[0-9a-f-]+\.toml$/);
    const content = await readFile(join(home, path), 'utf8');
    assert.match(content, /launchAtLogin = true/);
    assert.doesNotMatch(content, /presets|token|secret|password/);
    await assert.rejects(page.evaluate(() => window.flow.config.openArea('../state')), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.settings.exportGroup('general', '/tmp')), /INVALID_REQUEST/);
    await button('Codex и модели').click();
    await choose(setting('Модель по умолчанию'), 'detailed');
    await saved();
    await choose(setting('Усилие рассуждения'), 'high');
    await saved();
    // The instruction of a role stands on the page of the role.
    await page.getByRole('link', { name: 'Расширения', exact: true }).click();
    await choose(setting('Инструкция роли'), 'brief');
    await saved();
    await page.getByText('AGENTS.md', { exact: true }).waitFor();
    await page.keyboard.press('Control+i');
    await page.getByRole('heading', { level: 1, name: 'Входящие' }).waitFor();
    await desktop.close();
    desktop = undefined;
    await open();
    const result = await page.evaluate(async () => {
      const { settings } = window.flow;
      return { system: await settings.system(), general: await settings.get('general'), codex: await settings.get('codex') };
    });
    assert.equal(result.system.simulated, true);
    assert.ok(!result.system.notifications && result.system.tray && result.system.launchAtLogin);
    assert.equal(result.general.shortcuts.jump, 'J');
    assert.equal(result.general.language, 'system');
    assert.equal(result.general.layout, 'compact');
    assert.deepEqual(result.codex.presets.analyst, { model: 'detailed', effort: 'high', instruction: 'brief' });
    const runtime = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      const rows = runtime.prepare("SELECT fields FROM audit_log WHERE action='settings.changed' ORDER BY id").pluck().all();
      assert.deepEqual(rows.flatMap(row => JSON.parse(row)), ['language', 'layout', 'shortcuts', 'notifications', 'launchAtLogin',
        'tray', 'presets', 'presets', 'presets']);
    } finally { runtime.close(); }
  } finally {
    await desktop?.close();
    await rm(home, { force: true, recursive: true, maxRetries: 4 });
  }
});

test('new versioned jobs use the updated role without conferring authority through a stale test', {
  timeout: 125_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-roles-'));
  let app;
  try {
    app = await launch(home, { engine: true });
    const page = await app.firstWindow();
    const target = await prepareSummary(page);
    const { runId } = await page.evaluate(async ({ id, version }) => {
      const { settings, workflows, runs } = window.flow;
      const { presets } = await settings.get('codex');
      presets.analyst = { model: 'detailed', effort: 'high', instruction: 'brief' };
      await settings.set('codex', { presets });
      if (await workflows.lastTest({ id, version })) throw new Error('Stale test');
      return runs.start({ workflowId: id, version });
    }, target);
    const run = await until(page, async id => {
      const item = await window.flow.runs.get(id);
      return item.finishedAt && item;
    }, runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.find(item => item.kind === 'agent').model, 'detailed');
  } finally {
    await app?.close();
    await rm(home, { force: true, recursive: true, maxRetries: 4 });
  }
});
