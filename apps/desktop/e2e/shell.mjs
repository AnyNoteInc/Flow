import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { _electron as electron } from 'playwright';

test('isolated renderer and typed IPC in a clean FLOW_HOME', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-e2e-'));
  let desktop;
  try {
    desktop = await electron.launch({
      args: ['.'],
      chromiumSandbox: true,
      env: { ...process.env, FLOW_HOME: home, FLOW_CODEX_MODE: 'replay' },
    });
    const page = await desktop.firstWindow();
    await page.getByRole('heading', { level: 1, name: 'Входящие' }).waitFor();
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
    assert.deepEqual(await page.evaluate(() => window.flow.auth.status()), { available: false, method: null });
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
    await page.getByRole('textbox', { name: 'Поиск по разделам' }).fill('Подключения');
    await page.keyboard.press('Enter');
    await page.getByText('AGENTS.md').waitFor();
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Открыть папку', disabled: false }).waitFor();
    const initial = await page.evaluate(() => window.flow.config.report());
    assert.equal(await desktop.evaluate(() => globalThis.openedPath), home);
    assert.deepEqual(initial.errors, []);
    assert.ok(initial.loaded.includes('AGENTS.md'));
    await writeFile(join(home, 'AGENTS.md'), '');
    await page.getByText(/Используется последняя рабочая версия/).waitFor({ timeout: 10_000 });
    const updated = await page.evaluate(() => window.flow.config.report());
    assert.equal(updated.errors[0].path, 'AGENTS.md');
    assert.ok(updated.loaded.includes('AGENTS.md'));
    assert.equal(desktop.windows().length, 1);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
