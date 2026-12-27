import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch as launchDesktop, secondInstance } from './support/launch.mjs';
import { choose } from './support/select.mjs';

test('isolated renderer and typed IPC in a clean FLOW_HOME', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-e2e-'));
  let desktop;
  try {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    await page.getByRole('heading', { level: 1, name: 'Входящие' }).waitFor();
    await secondInstance(home, desktop);
    assert.equal((await readdir(join(home, 'logs/sessions'))).length, 1);
    const security = await desktop.evaluate(({ app, BrowserWindow }) => {
      const preferences = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      return {
        userData: app.getPath('userData'),
        logs: app.getPath('logs'),
        sandbox: preferences.sandbox,
        contextIsolation: preferences.contextIsolation,
        nodeIntegration: preferences.nodeIntegration,
      };
    });
    assert.deepEqual(security, {
      userData: join(home, 'state', 'electron'),
      logs: join(home, 'logs', 'processes'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    });
    await desktop.evaluate(({ session }) => {
      globalThis.downloadBlocked = new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 5_000);
        session.defaultSession.once('will-download', event => {
          clearTimeout(timer);
          resolve(event.defaultPrevented);
          event.preventDefault();
        });
      });
    });
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.download = 'sample.txt';
      link.href = 'data:text/plain,sample';
      link.click();
    });
    assert.equal(await desktop.evaluate(() => globalThis.downloadBlocked), true);
    assert.deepEqual(await page.evaluate(() => ({
      require: typeof window.require,
      process: typeof window.process,
      flow: typeof window.flow,
      invoke: typeof window.flow.invoke,
      send: typeof window.flow.send,
      nested: typeof window.flow.memory.codex.status,
    })), {
      require: 'undefined', process: 'undefined', flow: 'object', invoke: 'undefined',
      send: 'undefined', nested: 'function',
    });

    assert.equal(await page.evaluate(() => window.open('flow://ui/index.html') === null), true);
    const auth = await page.evaluate(() => window.flow.auth.status());
    assert.equal(auth.mode, 'replay');
    assert.equal(auth.available, true);
    await assert.rejects(page.evaluate(() => window.flow.on('other', () => {})));

    // Keep Finder/Explorer closed and verify the actual path received by the OS boundary.
    await desktop.evaluate(({ shell }) => {
      shell.openPath = async (path) => {
        globalThis.openedPath = path;
        return '';
      };
    });
    await assert.rejects(page.evaluate(() => window.flow.config.openFolder('/other')), /INVALID_REQUEST/);
    assert.equal(await desktop.evaluate(() => globalThis.openedPath), undefined);
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('textbox', { name: 'Поиск по разделам' }).fill('Расширения');
    await page.keyboard.press('Enter');
    await page.locator('section').filter({ hasText: 'Открыть папку' }).getByText('AGENTS.md', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Открыть папку', disabled: false }).waitFor();
    const initial = await page.evaluate(() => window.flow.config.report());
    assert.equal(await desktop.evaluate(() => globalThis.openedPath), home);
    assert.deepEqual(initial.errors, []);
    assert.ok(initial.loaded.includes('AGENTS.md'));
    await writeFile(join(home, 'AGENTS.md'), '');
    await page.getByRole('paragraph').filter({ hasText: 'Используется последняя рабочая версия' }).waitFor({ timeout: 10_000 });
    const updated = await page.evaluate(() => window.flow.config.report());
    assert.equal(updated.errors[0].path, 'AGENTS.md');
    assert.ok(updated.loaded.includes('AGENTS.md'));
    assert.equal(desktop.windows().length, 1);

    await page.getByRole('link', { name: 'Журналы' }).click();
    await page.getByText('Ядро «Потока» запущено').waitFor({ timeout: 5000 });
    await page.evaluate(() => window.flow.settings.set('data', { logLevel: 'debug' }));
    await page.getByText('Настройки сохранены').waitFor({ timeout: 5000 });
    await choose(page.getByLabel('Уровень события'), 'warn');
    await page.getByText('Файлы настроек изменились').waitFor({ timeout: 5000 });
    await page.getByRole('searchbox', { name: 'Поиск по журналу' }).fill('config.changed');
    await page.getByText('core · config.changed').first().waitFor({ state: 'attached', timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => window.flow.logs.query({ source: '../flow.db' })), []);
    await desktop.close();
    desktop = undefined;
    const sessions = join(home, 'logs', 'sessions');
    const files = await readdir(sessions);
    assert.equal(files.length, 1);
    const lines = (await readFile(join(sessions, files[0]), 'utf8')).trim().split('\n').map(row => JSON.parse(row));
    assert.equal(lines[0].event, 'core.start');
    assert.equal(lines.at(-1).event, 'core.stop');
    assert.ok(lines.every(row => row.session === lines[0].session));
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
